import 'reflect-metadata';
import {
  createTestDatabase,
  describePg,
  TestDatabaseContext,
} from '../../test/support/test-pg';
import { UserTotpEntity } from './entities/user-totp.entity';
import { TotpRepository } from './repositories/totp.repository';

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';

describePg('user_totp FORCE RLS under roxira_app', () => {
  let testDb: TestDatabaseContext;
  let repo: TotpRepository;

  beforeAll(async () => {
    testDb = await createTestDatabase('user_totp_rls');
    await testDb.owner.query(
      `INSERT INTO public.users (id, phone, username, login_email)
       VALUES
         ($1, '09122222101', 'totp_user_1', 'totp1@example.com'),
         ($2, '09122222102', 'totp_user_2', 'totp2@example.com')
       ON CONFLICT DO NOTHING`,
      [USER_1, USER_2],
    );
    repo = new TotpRepository(testDb.app.getRepository(UserTotpEntity));
  }, 120000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  it('enables FORCE RLS on public.user_totp', async () => {
    const [tbl] = await testDb.owner.query(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = 'user_totp'`,
    );
    expect(tbl?.relrowsecurity).toBe(true);
    expect(tbl?.relforcerowsecurity).toBe(true);
  });

  it('isolates user_totp rows by app.user_id and fails closed without it', async () => {
    await expect(
      repo.save({
        secretEnc: 'enc-secret-no-user',
        enabled: true,
        lastUsedStep: null,
      }),
    ).rejects.toThrow(/requires userId/);

    const saved = await repo.save({
      userId: USER_1,
      secretEnc: 'enc-secret-1',
      enabled: true,
      lastUsedStep: null,
    });
    expect(saved.userId).toBe(USER_1);

    const found1 = await repo.find(USER_1);
    expect(found1?.secretEnc).toBe('enc-secret-1');

    // User 2 cannot read User 1's TOTP secret
    const found2 = await repo.find(USER_2);
    expect(found2).toBeNull();

    // Fail-closed: direct query without app.user_id sees 0 rows
    const rawRows = await testDb.app.query(
      'SELECT user_id FROM public.user_totp WHERE user_id = $1',
      [USER_1],
    );
    expect(rawRows).toHaveLength(0);

    // Direct queries/mutations with wrong app.user_id fail closed
    await testDb.app.transaction(async (em) => {
      await em.query("SELECT set_config('app.user_id', $1, true)", [USER_2]);

      const wrongSelect = await em.query(
        'SELECT user_id FROM public.user_totp WHERE user_id = $1',
        [USER_1],
      );
      expect(wrongSelect).toHaveLength(0);

      const wrongUpdate = await em.query(
        'UPDATE public.user_totp SET enabled = false WHERE user_id = $1 RETURNING user_id',
        [USER_1],
      );
      expect(wrongUpdate[0]).toHaveLength(0);
      expect(wrongUpdate[1]).toBe(0);

      const wrongDelete = await em.query(
        'DELETE FROM public.user_totp WHERE user_id = $1 RETURNING user_id',
        [USER_1],
      );
      expect(wrongDelete[0]).toHaveLength(0);
      expect(wrongDelete[1]).toBe(0);

      await expect(
        em.query(
          `INSERT INTO public.user_totp (user_id, secret_enc, enabled)
           VALUES ($1, 'spoof-secret', true)`,
          [USER_1],
        ),
      ).rejects.toThrow(/row-level security policy/);
    });

    // advanceStep works for owner, fails for other user, and serialises concurrent attempts
    const advanced = await repo.advanceStep(USER_1, 42, null);
    expect(advanced).toBe(true);
    const otherAdvanced = await repo.advanceStep(USER_2, 43, '42');
    expect(otherAdvanced).toBe(false);

    const [c1, c2] = await Promise.all([
      repo.advanceStep(USER_1, 43, '42'),
      repo.advanceStep(USER_1, 43, '42'),
    ]);
    expect([c1, c2].filter(Boolean)).toHaveLength(1);

    await repo.remove(USER_1);
    expect(await repo.find(USER_1)).toBeNull();
  });
});
