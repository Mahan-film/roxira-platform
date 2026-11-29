import 'reflect-metadata';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
} from '../../test/support/test-pg';
import { PasskeyCredentialEntity } from './entities/passkey-credential.entity';
import { PasskeyRepository } from './repositories/passkey.repository';

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';

describePg('auth_passkey_credentials FORCE RLS under roxira_app', () => {
  let testDb: TestDatabaseContext;
  let repo: PasskeyRepository;

  beforeAll(async () => {
    testDb = await createTestDatabase('passkey_rls');
    await testDb.owner.query(
      `INSERT INTO public.users (id, phone, username, login_email)
       VALUES
         ($1, '09121111101', 'passkey_user_1', 'passkey1@example.com'),
         ($2, '09121111102', 'passkey_user_2', 'passkey2@example.com')
       ON CONFLICT DO NOTHING`,
      [USER_1, USER_2],
    );
    repo = new PasskeyRepository(
      testDb.app.getRepository(PasskeyCredentialEntity),
    );
  }, 120000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('enables FORCE RLS and locks SECURITY DEFINER lookup to BYPASSRLS owner + roxira_app', async () => {
    const [tbl] = await testDb.owner.query(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'auth_passkey_credentials'`,
    );
    expect(tbl?.relrowsecurity).toBe(true);
    expect(tbl?.relforcerowsecurity).toBe(true);

    const [fn] = await testDb.owner.query(
      `SELECT p.prosecdef,
              (r.rolsuper OR r.rolbypassrls) AS owner_can_bypass,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('roxira_app', p.oid, 'EXECUTE') AS app_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_roles r ON r.oid = p.proowner
       WHERE n.nspname = 'public'
         AND p.proname = 'lookup_passkey_by_credential_id'`,
    );
    expect(fn?.prosecdef).toBe(true);
    expect(fn?.owner_can_bypass).toBe(true);
    expect(fn?.public_exec).toBe(false);
    expect(fn?.app_exec).toBe(true);
  });

  it('enforces userId on create/save, isolates rows by app.user_id, and allows pre-auth SECURITY DEFINER lookup', async () => {
    await expect(
      repo.create({
        credentialId: 'cred-missing-user',
        publicKey: 'pk-missing',
        publicKeyAlg: -7,
      }),
    ).rejects.toThrow(/requires userId/);

    const missingUserEntity = new PasskeyCredentialEntity();
    missingUserEntity.credentialId = 'cred-missing-user-save';
    missingUserEntity.publicKey = 'pk-missing-save';
    missingUserEntity.publicKeyAlg = -7;
    await expect(repo.save(missingUserEntity)).rejects.toThrow(/requires userId/);

    const created1 = await repo.create({
      userId: USER_1,
      credentialId: 'cred-user-1',
      publicKey: 'pk-cose-1',
      publicKeyAlg: -7,
      signCount: 0,
      backedUp: false,
      label: 'Key 1',
    });
    expect(created1.userId).toBe(USER_1);

    const created2 = await repo.create({
      userId: USER_2,
      credentialId: 'cred-user-2',
      publicKey: 'pk-cose-2',
      publicKeyAlg: -7,
      signCount: 0,
      backedUp: false,
      label: 'Key 2',
    });
    expect(created2.userId).toBe(USER_2);

    // User 1 sees only User 1's passkey; User 2 sees only User 2's passkey
    const list1 = await repo.findByUserId(USER_1);
    expect(list1.map((c) => c.credentialId)).toEqual(['cred-user-1']);
    const list2 = await repo.findByUserId(USER_2);
    expect(list2.map((c) => c.credentialId)).toEqual(['cred-user-2']);

    // Pre-auth lookup by credentialId works without app.user_id via SECURITY DEFINER
    const byCred = await repo.findByCredentialId('cred-user-1');
    expect(byCred?.userId).toBe(USER_1);
    expect(byCred?.publicKeyAlg).toBe(-7);
    expect(byCred?.backedUp).toBe(false);
    expect(await repo.findByCredentialId('cred-does-not-exist')).toBeNull();

    // Post-assertion save() updates signCount under app.user_id scope
    byCred!.signCount = 5;
    byCred!.backedUp = true;
    const saved = await repo.save(byCred!);
    expect(saved.signCount).toBe(5);
    expect(saved.backedUp).toBe(true);
    const reloaded = await repo.findByCredentialId('cred-user-1');
    expect(reloaded?.signCount).toBe(5);
    expect(reloaded?.backedUp).toBe(true);

    // Direct table queries without app.user_id fail closed (0 rows)
    const rawNoScope = await testDb.app.query(
      'SELECT id FROM public.auth_passkey_credentials WHERE credential_id = $1',
      ['cred-user-1'],
    );
    expect(rawNoScope).toHaveLength(0);

    // Direct table queries/mutations with wrong app.user_id fail closed
    await testDb.app.transaction(async (em) => {
      await em.query("SELECT set_config('app.user_id', $1, true)", [USER_2]);

      const wrongUserSelect = await em.query(
        'SELECT id FROM public.auth_passkey_credentials WHERE credential_id = $1',
        ['cred-user-1'],
      );
      expect(wrongUserSelect).toHaveLength(0);

      const wrongUserUpdate = await em.query(
        'UPDATE public.auth_passkey_credentials SET sign_count = 999 WHERE credential_id = $1 RETURNING id',
        ['cred-user-1'],
      );
      expect(wrongUserUpdate[0]).toHaveLength(0);
      expect(wrongUserUpdate[1]).toBe(0);

      const wrongUserDelete = await em.query(
        'DELETE FROM public.auth_passkey_credentials WHERE credential_id = $1 RETURNING id',
        ['cred-user-1'],
      );
      expect(wrongUserDelete[0]).toHaveLength(0);
      expect(wrongUserDelete[1]).toBe(0);

      await expect(
        em.query(
          `INSERT INTO public.auth_passkey_credentials (user_id, credential_id, public_key, public_key_alg)
           VALUES ($1, 'cred-spoof', 'pk-spoof', -7)`,
          [USER_1],
        ),
      ).rejects.toThrow(/row-level security policy/);
    });
  });
});
