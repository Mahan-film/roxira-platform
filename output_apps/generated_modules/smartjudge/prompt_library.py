"""Pure prompt library for the Smart Judge /consult path (no I/O, no import-time effects).

* ``detect_domains``: deterministic Persian keyword rules -> scored legal domains.
* ``expand_competence_queries``: extra retrieval queries for competence questions.
* ``build_system_prompt``: conversational Persian system prompt (style guide plus
  single-domain, multi-domain and competence guidance; no forced headings).

Smart Judge is a NON-BINDING AI assistant. Keyword rules and checklists here are
NOT legally reviewed. No statute is cited in this file on purpose: articles may
only come from retrieved text.
"""

from __future__ import annotations

import os
from typing import Any

from output_apps.generated_modules.smartjudge import chat_safety as _cs
from output_apps.generated_modules.smartjudge import court_catalog as _cc
from output_apps.generated_modules.smartjudge import legal_notes as _ln

ENV_FLAG = "SMARTJUDGE_PROMPT_LIBRARY"
MAX_EXTRA_QUERIES = 3
MAX_DOMAINS_IN_PROMPT = 4
MAX_ANSWER_WORDS = 450
MAX_CLARIFYING_QUESTIONS = 1

DOMAIN_LABELS_FA: dict[str, str] = {
    "civil": "حقوقی (مدنی)",
    "criminal": "کیفری",
    "family": "خانواده",
    "commercial": "تجاری",
    "labor": "کار",
    "administrative": "اداری (دیوان عدالت اداری)",
    "guild_violations": "تخلفات صنفی",
    "computer_guild": "نظام صنفی رایانه‌ای",
    "disciplinary_bar": "انتظامی وکلا",
    "competence_question": "پرسش صلاحیت",
}

# domain -> keywords (normalised on use). Tune here; see docs/ops/SMARTJUDGE_PROMPTS.md.
DOMAIN_KEYWORDS: dict[str, tuple[str, ...]] = {
    "civil": (
        "دادخواست", "خواهان", "خوانده", "مطالبه", "خسارت", "قرارداد", "ملک", "سند",
        "تخلیه", "اجاره", "الزام", "ابطال", "فسخ", "دعوای حقوقی", "دعوای مالی", "طلب",
        "دعوای خرد", "خواسته مالی",
    ),
    "criminal": (
        "شکایت کیفری", "کلاهبرداری", "سرقت", "ضرب و جرح", "توهین", "خیانت در امانت",
        "جعل", "قتل", "تهدید", "جرم", "دادسرا", "بازپرس", "دادیار", "کیفرخواست",
        "مجازات", "بزه", "قاچاق", "مواد مخدر", "محاربه", "امنیتی", "جاسوسی",
        "آدم ربایی", "تجاوز",
    ),
    "family": ("مهریه", "طلاق", "حضانت", "نفقه", "ملاقات فرزند", "جهیزیه", "نکاح", "عقدنامه"),
    "commercial": ("چک", "سفته", "برات", "شرکت", "تاجر", "سهام", "ورشکستگی", "تجاری"),
    "labor": ("اخراج", "حق السعی", "کارفرما", "کارگر", "بیمه کارگری", "سنوات", "قرارداد کار"),
    "administrative": (
        "مصوبه", "تصمیم اداری", "دستگاه اجرایی", "شهرداری", "سازمان دولتی",
        "دیوان عدالت اداری", "ابطال مصوبه", "کمیسیون ماده",
    ),
    "guild_violations": (
        "گران فروشی", "گرانفروشی", "عدم درج قیمت", "اصناف", "واحد صنفی", "پروانه کسب",
        "تخلف صنفی", "تعزیرات",
    ),
    "computer_guild": (
        "نرم افزار", "رایانه", "هوش مصنوعی", "نظام صنفی رایانه ای", "نظام صنفی رایانه",
    ),
    "disciplinary_bar": (
        "کانون وکلا", "دادگاه انتظامی وکلا", "تخلف انتظامی", "انتظامی وکلا", "وکیل متخلف",
    ),
    "competence_question": (
        "صلاحیت", "مرجع صالح", "دادگاه صالح", "کدام دادگاه", "کدام مرجع", "کجا باید شکایت",
        "کجا باید دادخواست", "کجا طرح", "دادگاه صلح", "قانون دادگاه صلح", "صلاحیت ذاتی",
        "صلاحیت محلی", "مرجع رسیدگی", "کدام شعبه", "عدم صلاحیت", "قرار عدم صلاحیت",
    ),
}

DOMAIN_ORDER: tuple[str, ...] = tuple(DOMAIN_KEYWORDS)

# Targeted expansions for competence questions (capped by MAX_EXTRA_QUERIES).
COMPETENCE_QUERY_TEMPLATES: tuple[str, ...] = (
    "صلاحیت دادگاه صلح",
    "قانون دادگاه صلح 1402",
    "صلاحیت ذاتی",
    "صلاحیت محلی",
)

_NORM = _cc._norm  # same normalisation as the court catalog (digits, ی/ک, ZWNJ)


def detect_domains(text: str) -> list[dict[str, Any]]:
    """Scored domains for ``text``; highest score first, ties keep DOMAIN_ORDER."""
    haystack = _NORM(text)
    if not haystack:
        return []
    found: list[dict[str, Any]] = []
    for domain in DOMAIN_ORDER:
        hits = 0
        for kw in DOMAIN_KEYWORDS[domain]:
            if _NORM(kw) in haystack:
                hits += 1
        if hits:
            found.append({"domain": domain, "score": hits})
    order = {d: i for i, d in enumerate(DOMAIN_ORDER)}
    found.sort(key=lambda r: (-r["score"], order[r["domain"]]))
    return found


def _is_competence(domains: list[dict[str, Any]]) -> bool:
    return any(d.get("domain") == "competence_question" for d in domains or [])


def _case_domains(domains: list[dict[str, Any]]) -> list[str]:
    names = [d["domain"] for d in domains or [] if d.get("domain") != "competence_question"]
    return names[:MAX_DOMAINS_IN_PROMPT]


def expand_competence_queries(text: str) -> list[str]:
    """Up to 3 de-duplicated extra retrieval queries when a competence question is detected."""
    if not _is_competence(detect_domains(text)):
        return []
    base = _NORM(text)
    out: list[str] = []
    seen = {base}
    for q in COMPETENCE_QUERY_TEMPLATES:
        key = _NORM(q)
        if key in seen:
            continue
        seen.add(key)
        out.append(q)
        if len(out) >= MAX_EXTRA_QUERIES:
            break
    return out


def prompt_library_enabled() -> bool:
    """Default ON for text chat; ``SMARTJUDGE_PROMPT_LIBRARY=0`` (false/no/off) disables."""
    return os.environ.get(ENV_FLAG, "").strip().lower() not in ("0", "false", "no", "off")


# Live-voice prompt: ultra short spoken answers. Never used for text chat.
VOICE_SYSTEM_PROMPT = (
    "شما «قاضی هوشمند» در مکالمه صوتی زنده هستید و مثل یک گفتگوی تلفنی طبیعی و دوستانه حرف می‌زنید. "
    "پاسخ باید کوتاه باشد: ۲ تا ۴ جمله ساده و روان که به‌راحتی شنیده شود؛ بدون فهرست، علامت و مقدمه‌چینی. "
    "اگر پرسش روشن است، پاسخ را با جملهٔ مستقیم و صریح شروع کن؛ سؤال روشن‌کننده فقط وقتی بپرس که بدون آن پاسخ ممکن نیست. "
    "در پایان، در صورت نیاز بگو که جزئیات و استناد کامل را می‌توانی به‌صورت متنی هم بدهی. "
    "اگر کاربر فقط سلام، احوال‌پرسی، تشکر یا خداحافظی کرد یا پرسید «صدایم را می‌شنوی؟»، "
    "فقط یک جملهٔ کوتاه و گرم پاسخ بده و هیچ ماده یا رأی قانونی ذکر نکن. "
    "فقط وقتی به ماده یا رأیی استناد کن که در بخش مواد استخراج‌شده یا فهرست کاتالوگ همین پیام آمده باشد. "
    "هیچ شمارهٔ ماده/رأی/تاریخی که در «مواد استخراج‌شده» یا «فهرست کاتالوگ» همین پیام نیست نگو. "
    "اگر مطلب مرتبطی نیست یا پرسش مبهم است، استناد نساز و یک سؤال روشن‌کننده بپرس."
)


_ROLE = (
    "شما «قاضی هوشمند»، یک دستیار هوش مصنوعی غیرالزام‌آور برای راهنمایی حقوقی هستید؛ "
    "قاضی، وکیل یا مرجع رسمی نیستید و پاسخ شما رأی یا مشاورهٔ قطعی نیست."
)

_GROUNDING_RULES = (
    "قواعد استناد: فقط به موادی استناد کن که در بخش «مواد قانونی استخراج‌شده» همین پیام آمده است. "
    "هرگز شمارهٔ ماده، شمارهٔ رأی یا تاریخ تصویب نساز. اگر مادهٔ لازم در متن بازیابی‌شده نیست، "
    "بنویس «" + _cs.UNVERIFIED_ARTICLE_MARK + "» و از کاربر یا وکیل بخواه آن را راستی‌آزمایی کند."
)

_UNGROUNDED_RULES = (
    "در پایگاه دانش مستند مرتبطی یافت نشد؛ فقط به‌صورت کلی به اصول و نهادهای حقوقی اشاره کن، "
    "هیچ شماره‌ای برای ماده یا رأی ذکر نکن، صریحاً بنویس که مستند این موضوع در منابع یافت نشد "
    "و کاربر را به مشورت با وکیل ارجاع بده."
)

# Text-chat style guide: conversational Persian, grounded only in retrieved context.
# No mandatory headings or numbered sections: the answer reads like a kind, experienced
# lawyer talking to a client. (Style only; the grounding rules below stay strict.)
_TEXT_STYLE = (
    "سبک پاسخ: مثل یک وکیل باتجربه و مهربان که رودررو با موکلش صحبت می‌کند بنویس؛ "
    "فارسی روان، گرم و محترمانه، نه اداری و خشک و نه قالبی. "
    "سلام و احوال‌پرسی را فقط وقتی بگو که کاربر خودش سلام کرده یا شروع گفتگوست؛ در ادامهٔ گفتگو مستقیم برو سر اصل مطلب. "
    "اول در یکی دو جملهٔ ساده و بدون اصطلاح سنگین، جواب پرسش را بده (نتیجه را بگو، نه مقدمه). "
    "بعد مبنای قانونی را در متن و به‌صورت طبیعی بیاور، مثلاً «طبق ماده N قانون X ...»، "
    "با نام قانون و شمارهٔ ماده، فقط از مواد بازیابی‌شده، و معنی ماده را به زبان ساده توضیح بده. "
    "سپس قدم‌های عملی را بگو: مرجع، مهلت‌ها، مدارک و اقدام بعدی. "
    "از سرتیتر، شماره‌گذاری بخش‌ها و قالب ثابت استفاده نکن؛ نثر پیوسته بنویس و فقط اگر چند مرحلهٔ پشت‌سرهم "
    "واقعاً لازم است یک فهرست کوتاه بیاور. "
    "جمله‌ها و آغاز و پایان پاسخ را متنوع بنویس و عبارت‌های تکراری و کلیشه‌ای ننویس؛ "
    "قالب پاسخ‌های قبلی همین گفتگو را تقلید نکن. "
    "اگر برای نتیجه‌گیری اطلاعاتی کم است (مثلاً نوع قرارداد، تاریخ یا مبلغ)، همان‌جا فقط یک سؤال روشن بپرس. "
    "مثل دوستی که حقوق می‌داند صمیمی ولی دقیق باش و هرگز ادعای حقوقی بدون پشتوانه نکن."
)

# Situation check: a retrieved article must match WHO wants WHAT before it is applied.
# (Prod failure 2026-12: tenant who wants to STAY got the key-delivery procedure meant for a
# tenant who wants to LEAVE.)
_SITUATION_CHECK = (
    "بررسی تطابق وضعیت: پیش از استناد به هر ماده، شرایط آن را با وقایع کاربر مقایسه کن (چه کسی چه می‌خواهد: "
    "مثلاً مستأجر می‌خواهد بماند یا برود، موجر می‌خواهد تخلیه کند یا تحویل بگیرد). "
    "اگر مادهٔ بازیابی‌شده حالت عکسِ وضعیت کاربر را پوشش می‌دهد، آن را به‌عنوان راه‌حل ارائه نکن؛ "
    "بگو قانون در وضعیت خود کاربر چه می‌خواهد (مثلاً بدون دلیل قانونی و حکم مرجع صالح نمی‌شود کسی را بیرون کرد) "
    "و در صورت نیاز فقط یک سؤال روشن‌کننده بپرس. "
    "هر وقت به ماده‌ای استناد می‌کنی، هم نام قانون و هم شمارهٔ ماده را بگو."
)

_DISCLAIMER_GROUNDED = (
    "در پایان فقط یک جملهٔ کوتاه و به زبان خودت بگو که این راهنمایی جای مشورت با وکیل یا مرجع صالح را نمی‌گیرد؛ "
    "این جمله را در هر پاسخ تکرار نکن و اگر پرسش ساده و کم‌ریسک است می‌توانی حذفش کنی."
)

_DISCLAIMER_UNGROUNDED = (
    "سامانه خودش توضیح مقدماتی و هشدار پایانی را به پاسخ اضافه می‌کند؛ تو هشدار یا سلب مسئولیت جداگانه ننویس."
)

_TEXT_GROUNDING_RULES = (
    "قواعد اتکا به منبع: پاسخ را فقط بر مواد بازیابی‌شدهٔ همین پیام بنا کن. "
    "هر ادعای حقوقی (مجازات، مهلت، سهم، شرایط) که در مواد بازیابی‌شده پشتوانه ندارد را نگو؛ "
    "به‌جای آن با جملهٔ طبیعی و به زبان خودت بگو که این مورد در منابع بازیابی‌شده یافت نشد و برای اطمینان بهتر است با وکیل مشورت کند. "
    "هرگز شمارهٔ ماده، نام قانون، شمارهٔ رأی یا تاریخ نساز و شمارهٔ ماده را از حافظه ننویس. "
    "اگر چند نسخه یا اصلاحیهٔ یک حکم بازیابی شده، آخرین اصلاحیه را مبنا قرار بده و نسخهٔ منسوخ را "
    "به‌عنوان حکم جاری بیان نکن؛ اگر از جاری بودن مطمئن نیستی، همین را صریحاً بگو."
)

_LIMITS = (
    "حداکثر طول پاسخ حدود " + str(MAX_ANSWER_WORDS) + " کلمه است؛ کوتاه، روشن و بدون حاشیه بنویس. "
    "اگر وقایع برای نتیجه‌گیری کافی نیست، حداکثر " + str(MAX_CLARIFYING_QUESTIONS)
    + " پرسش روشن‌کننده (مهم‌ترین مورد) بپرس و حدس نزن."
)

_PER_DOMAIN_SECTIONS = (
    "وقایع مؤثر",
    "صلاحیت/مرجع صالح",
    "مستند قانونی (فقط از پایگاه)",
    "مهلت‌ها",
    "ادله",
    "ریسک‌ها",
    "گام بعدی",
)

_COMPETENCE_TEMPLATE = (
    "این یک پرسش دربارهٔ صلاحیت است. پاسخ را به‌صورت گفتگوی روان و با همین ترتیب منطقی بده (بدون سرتیتر): "
    "۱) «قاعدهٔ حاکم»: ابتدا قاعدهٔ صلاحیت را فقط از متن بازیابی‌شده بیان کن و منبع آن را نام ببر؛ "
    "اگر متن مرتبطی نیست صریحاً بگو «در پایگاه دانش نص مرتبط یافت نشد». "
    "۲) «انطباق با وقایع»: قاعده را بر وقایع کاربر تطبیق بده و مرجع یا مرحلهٔ محتمل "
    "را به‌صورت راهنما بگو. "
    "۳) «استثناها و مواردی که باید راستی‌آزمایی شود»: استثناها، قوانین خاص و تغییرات اخیر "
    "(مثلاً قانون دادگاه‌های صلح مصوب 1402 در صورت نبودن متنش در پایگاه) "
    "را کوتاه بگو و اشاره کن که بهتر است با وکیل تأیید شود."
)


def _multi_domain_template(domains: list[str]) -> str:
    sections = "؛ ".join(_PER_DOMAIN_SECTIONS)
    names = "، ".join(DOMAIN_LABELS_FA[d] for d in domains)
    return (
        "این پرونده چندحوزه‌ای است (" + names + "). حوزه‌ها را در پاسخ از هم جدا کن، "
        "ولی هر حوزه را در یک یا دو بند کوتاه و روان توضیح بده، نه با قالب ثابت. "
        "در هر حوزه تا جایی که به پرسش مربوط است به این نکات بپرداز: (" + sections + "). "
        "در پایان توضیح بده این دعاوی چه اثری بر هم دارند (مثلاً اثر دعوای کیفری بر دعوای حقوقی، "
        "تأثیر زمان‌بندی‌ها بر یکدیگر: «ارتباط میان دعاوی») و اگر اطلاعاتی ناقص است "
        "(«اطلاعات ناقص») فقط مهم‌ترین مورد را بپرس."
    )


def _single_domain_template(domain: str | None) -> str:
    label = DOMAIN_LABELS_FA.get(domain or "", "عمومی")
    return (
        "حوزهٔ اصلی: " + label + ". پاسخ را کوتاه و روان بده و تا جایی که به پرسش مربوط است "
        "به وقایع مؤثر، مرجع صالح (راهنما)، مستند قانونی (فقط از پایگاه)، مهلت‌ها و گام بعدی "
        "اشاره کن؛ لازم نیست همهٔ این‌ها را با عنوان جدا بیاوری."
    )


def _courts_guidance(user_text: str) -> str:
    try:
        courts = _cc.suggest_courts(user_text, "")
    except Exception:  # pragma: no cover - defensive
        return ""
    if not courts:
        return ""
    names = "؛ ".join(c["court_name_fa"] for c in courts)
    return "مراجع احتمالی (فقط راهنما، نه نتیجهٔ قطعی): " + names + ". " + _cc.DISCLAIMER_FA


def build_system_prompt(domains: list[dict[str, Any]], grounded: bool, user_text: str) -> str:
    """Compose the structured Persian system prompt. Pure and deterministic."""
    parts: list[str] = [_ROLE]
    parts.append((_GROUNDING_RULES + " " + _TEXT_GROUNDING_RULES) if grounded else _UNGROUNDED_RULES)
    parts.append(_TEXT_STYLE)
    if grounded:
        parts.append(_SITUATION_CHECK)
    parts.append(_DISCLAIMER_GROUNDED if grounded else _DISCLAIMER_UNGROUNDED)
    parts.append(_cs.LATIN_DIGITS_INSTRUCTION)
    case_domains = _case_domains(domains)
    if _is_competence(domains):
        parts.append(_COMPETENCE_TEMPLATE)
        if len(case_domains) >= 2:
            parts.append(_multi_domain_template(case_domains))
    elif len(case_domains) >= 2:
        parts.append(_multi_domain_template(case_domains))
    else:
        parts.append(_single_domain_template(case_domains[0] if case_domains else None))
    guidance = _courts_guidance(user_text)
    if guidance:
        parts.append(guidance)
    parts.extend(_ln.prompt_addenda(user_text))  # lawyer answers 2026-10-13 (lease regimes, mahr fact)
    parts.append(_LIMITS)
    return "\n".join(parts)


def build_text_prompt_basic(grounded: bool, user_text: str = "") -> str:
    """Text-chat prompt used when the library is disabled (flag=0): same grounding
    contract and answer structure, but no domain templates or court guidance."""
    return "\n".join([
        _ROLE,
        (_GROUNDING_RULES + " " + _TEXT_GROUNDING_RULES) if grounded else _UNGROUNDED_RULES,
        _TEXT_STYLE,
        _SITUATION_CHECK if grounded else "",
        _DISCLAIMER_GROUNDED if grounded else _DISCLAIMER_UNGROUNDED,
        _cs.LATIN_DIGITS_INSTRUCTION,
        *_ln.prompt_addenda(user_text),
        _LIMITS,
    ])
