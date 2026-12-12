import {
  fixPersianChars,
  normaliseKey,
  normaliseText,
  parseJalaliDate,
  parseMoneyRials,
  toAsciiDigits,
} from './normalise';

describe('toAsciiDigits', () => {
  it('converts Persian digits', () => {
    expect(toAsciiDigits('۱۲۳۴۵۶۷۸۹۰')).toBe('1234567890');
  });

  it('converts Arabic-Indic digits', () => {
    expect(toAsciiDigits('١٢٣')).toBe('123');
  });
});

describe('fixPersianChars', () => {
  it('maps Arabic yeh/kaf to Persian', () => {
    expect(fixPersianChars('علي')).toBe('علی');
    expect(fixPersianChars('كتاب')).toBe('کتاب');
  });

  it('keeps a ZWNJ between letters and collapses extra spaces', () => {
    expect(normaliseText('حساب\u200cهای   دریافتنی')).toBe('حساب\u200cهای دریافتنی');
    expect(normaliseText('می\u200c\u200cشود')).toBe('می\u200cشود');
  });

  it('drops a ZWNJ next to a space or at the ends, and bidi marks', () => {
    expect(normaliseText('نام\u200c و نام')).toBe('نام و نام');
    expect(normaliseText('نام \u200cو')).toBe('نام و');
    expect(normaliseText('\u200cنام\u200c')).toBe('نام');
    expect(normaliseText('\u200fنام\u200eو')).toBe('نام و');
  });

  it('matches with and without ZWNJ in keys', () => {
    expect(normaliseKey('حساب\u200cهای دریافتنی')).toBe(normaliseKey('حساب های دریافتنی'));
    expect(normaliseKey('حساب\u200cهای دریافتنی')).toBe(normaliseKey('حسابهای دریافتنی'));
  });
});

describe('parseMoneyRials', () => {
  it('parses Persian rials with thousand separators', () => {
    expect(parseMoneyRials('۱۲٬۵۰۰٬۰۰۰ ریال')).toBe(12500000);
  });

  it('converts toman to rials (x10)', () => {
    expect(parseMoneyRials('۲٬۵۰۰٬۰۰۰ تومان')).toBe(25000000);
  });

  it('parses plain ASCII amounts', () => {
    expect(parseMoneyRials('12,500,000')).toBe(12500000);
  });

  it('returns null for empty values', () => {
    expect(parseMoneyRials('')).toBeNull();
  });
});

describe('parseJalaliDate', () => {
  it('converts 1403/07/15 to 2024-10-06', () => {
    expect(parseJalaliDate('1403/07/15')).toBe('2024-10-06');
  });

  it('converts Persian-digit dates with one-digit month', () => {
    expect(parseJalaliDate('۱۴۰۳-۷-۱۵')).toBe('2024-10-06');
  });

  it('converts Nowruz 1403/01/01 to 2024-03-20', () => {
    expect(parseJalaliDate('1403/01/01')).toBe('2024-03-20');
  });

  it('converts Nowruz 1400/01/01 to 2021-03-21', () => {
    expect(parseJalaliDate('1400/01/01')).toBe('2021-03-21');
  });

  it('passes through ISO Gregorian dates', () => {
    expect(parseJalaliDate('2024-10-06')).toBe('2024-10-06');
    expect(parseJalaliDate('2024-10-06T10:00:00.000Z')).toBe('2024-10-06');
  });

  it('converts compact 8-digit YYYYMMDD DBF dates (Jalali and Gregorian)', () => {
    expect(parseJalaliDate('14030715')).toBe('2024-10-06');
    expect(parseJalaliDate('20241006')).toBe('2024-10-06');
    expect(parseJalaliDate('14031301')).toBeNull();
  });

  it('rejects invalid input', () => {
    expect(parseJalaliDate('not-a-date')).toBeNull();
    expect(parseJalaliDate('1403/13/01')).toBeNull();
    expect(parseJalaliDate('1403/12/31')).toBeNull();
  });
});

describe('normaliseEnumValue — qualified Persian labels (owner ERP challenge DB)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { normaliseEnumValue } = require('./normalise');
  const field = {
    key: 'accountType',
    labelFa: 'ماهیت حساب',
    required: true,
    type: 'enum' as const,
    enumValues: ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'],
    enumAliases: {
      دارایی: 'ASSET',
      بدهی: 'LIABILITY',
      سرمایه: 'EQUITY',
      درآمد: 'REVENUE',
      هزینه: 'EXPENSE',
      'بهای تمام شده': 'EXPENSE',
      'سایر درآمدها': 'REVENUE',
    },
  };
  it.each([
    ['دارایی جاری', 'ASSET'],
    ['بدهی جاری', 'LIABILITY'],
    ['سرمایه', 'EQUITY'],
    ['درآمد', 'REVENUE'],
    ['سایر درآمدها', 'REVENUE'],
    ['بهای تمام شده', 'EXPENSE'],
    ['هزینه اداری', 'EXPENSE'],
    ['هزینه مالی', 'EXPENSE'],
    ['asset', 'ASSET'],
  ])('%s -> %s', (raw, expected) => {
    expect(normaliseEnumValue(raw, field)).toBe(expected);
  });
  it('leaves an unknown label unchanged', () => {
    expect(normaliseEnumValue('چیز دیگر', field)).toBe('چیز دیگر');
  });
});
