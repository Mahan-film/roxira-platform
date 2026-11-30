#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
تزریق نمونهٔ اثبات-مفهوم (proof-of-concept) قانون صدور چک (اصلاحی ۱۳۹۷) به
کالکشن جدید Qdrant ``iran_laws_v2`` — یک نقطه به ازای هر ماده، با متادیتای
کامل (``law_name, law_type, article_no, chapter, approval_date, status,
source_url``) و embedding واقعی bge-m3 (محلی، بدون هزینهٔ API).

⚠️ متن هر ماده در ``CHEQUE_LAW_ARTICLES`` خلاصهٔ ساختاریافته (نه رونوشت
کلمه‌به‌کلمهٔ رسمی) از منبع ``way2law.ir`` است — نقطهٔ شروعی بسیار دقیق‌تر از
دادهٔ ساختگی فعلی (بازه‌ای، ۴۹ متن تکراری برای هزاران ماده)، اما باید پیش از
اتکای کامل تولیدی با متن رسمی qavanin.ir/rc.majlis.ir جایگزین شود (به بک‌لاگ
docs/W6_legal_corpus_diagnosis.md مراجعه کنید).

این اسکریپت کالکشن ``iran_laws_bge_m3`` تولیدی را دست نمی‌زند؛ فقط در
``iran_laws_v2`` (که با ``LIGHTRAG_QDRANT_COLLECTION=iran_laws_v2`` قابل
سوییچ است) upsert می‌کند.
"""
from __future__ import annotations

import hashlib
import json
import os
import urllib.error
import urllib.request
import uuid

QDRANT_URL = os.environ.get("QDRANT_URL", "http://qdrant_prod:6333")
COLLECTION = "iran_laws_v2"
VECTOR_SIZE = 1024
NAMESPACE = uuid.UUID("6f1c2c9a-0d2b-4a44-9d5f-2f6a9b1c7e10")
SOURCE_URL = "https://way2law.ir/check-issuance-law-1355-1397/"

# (article_no, text) — به‌ترتیب مواد قانون صدور چک با اصلاحات ۱۳۹۷.
CHEQUE_LAW_ARTICLES = [
    (1, "انواع چک عبارت‌اند از: چک عادی (صادره عهده بانک توسط اشخاص)، چک تایید شده (تایید بانک محال‌علیه)، چک تضمین‌شده (صادر و تضمین‌شده توسط بانک) و چک مسافرتی (قابل پرداخت در شعب/نمایندگی‌های بانک). تبصره: مقررات این قانون شامل چک‌های الکترونیکی (داده‌پیام) نیز می‌شود؛ بانک مرکزی موظف است ظرف یک سال دستورالعمل‌های لازم را صادر کند."),
    (2, "چک‌های صادره عهدهٔ بانک‌های داخل ایران در حکم اسناد لازم‌الاجراء است و دارنده می‌تواند به استناد گواهینامهٔ عدم پرداخت، وجه چک را از صادرکننده وصول کند. دارنده شامل کسی است که چک در وجه او صادر یا به او پشت‌نویسی شده، یا حامل چک (در چک‌های در وجه حامل) یا نمایندهٔ قانونی اوست. تبصره: دارنده می‌تواند کلیهٔ خسارات و هزینه‌های مستقیم وارده را نیز از دادگاه مطالبه کند."),
    (3, "صادرکنندهٔ چک باید در تاریخ مندرج در آن، معادل مبلغ چک وجه نقد در بانک محال‌علیه داشته باشد و نباید تمام یا قسمتی از آن وجه را برداشت کند یا دستور عدم پرداخت دهد یا چک را طوری تنظیم کند که بانک به آن ترتیب اثر ندهد."),
    ("3-mokarrar", "چک فقط در تاریخ مندرج در آن یا پس از آن تاریخ قابل وصول است (ماده ۳ مکرر)."),
    (4, "چنانچه موجودی حساب صادرکننده برای پرداخت چک کافی نباشد، بانک مکلف است بلافاصله عدم پرداخت را در سامانهٔ یکپارچهٔ بانک مرکزی ثبت و گواهینامهٔ عدم پرداخت حاوی کد رهگیری، مشخصات چک، هویت صادرکننده و علت عدم پرداخت صادر و نسخهٔ دوم آن را به صادرکننده ابلاغ کند."),
    (5, "اگر موجودی حساب کمتر از مبلغ چک باشد، بانک باید معادل موجودی را به دارنده بپردازد و دارنده در صورت تمایل، با دریافت گواهینامهٔ کسری موجودی که جانشین اصل چک می‌شود، نسبت به مانده اقدام کند."),
    ("5-mokarrar", "پس از ثبت عدم پرداخت چک در سامانهٔ یکپارچه، ظرف ۲۴ ساعت کلیهٔ بانک‌ها مکلف‌اند تا رفع سوءاثر، از این اقدامات نسبت به صادرکننده اجرا کنند: الف) عدم افتتاح حساب جدید یا صدور کارت بانکی جدید؛ ب) مسدود کردن وجوه صادرکننده تا میزان کسری چک؛ ج) عدم پرداخت تسهیلات بانکی یا صدور ضمانت‌نامهٔ ارزی یا ریالی؛ د) عدم گشایش اعتبار اسنادی. رفع سوءاثر با واریز کسری، ارائهٔ چک، رضایت دارندهٔ چک، حکم قضایی مبنی بر برائت یا انقضای سه سال از تاریخ صدور گواهینامهٔ عدم پرداخت امکان‌پذیر است (ماده ۵ مکرر)."),
    (6, "صدور و انتقال دسته‌چک صرفاً از طریق سامانهٔ صدور یکپارچهٔ چک (صیاد) انجام می‌شود؛ این سامانه اعتبارسنجی متقاضی را انجام و سقف اعتبار صدور چک را تعیین می‌کند. حداکثر اعتبار دسته‌چک سه سال است."),
    (7, "هر کس در تاریخ مندرج در چک وجهی نداشته یا کمتر از مبلغ چک داشته باشد و به تعهد خود عمل نکند، به شرح زیر محکوم می‌شود: الف) مبلغ کمتر از ده میلیون ریال، حبس تا شش ماه؛ ب) مبلغ بین ده تا پنجاه میلیون ریال، حبس از شش ماه تا یک سال؛ ج) مبلغ بیش از پنجاه میلیون ریال، حبس از یک تا دو سال و ممنوعیت افتتاح حساب و دریافت دسته‌چک به مدت دو سال."),
    (8, "چک‌های صادره عهدهٔ بانک‌های خارج از کشور که منتهی به صدور گواهینامهٔ عدم پرداخت شود، از حیث کیفری مشمول مقررات این قانون است."),
    (9, "چنانچه صادرکننده پیش از شکایت کیفری، وجه چک را نقداً به دارنده بپردازد یا موجبات پرداخت را فراهم کند، قابل تعقیب کیفری نیست و بانک باید معادل مبلغ چک را در حساب صادرکننده مسدود کند."),
    (10, "هر کس با علم به بسته بودن حساب بانکی خود مبادرت به صدور چک کند، عمل او در حکم صدور چک بی‌محل است و به حداکثر مجازات مندرج در ماده (۷) محکوم می‌شود و مجازات او قابل تعلیق نیست."),
    (11, "جرائم موضوع این قانون بدون شکایت دارندهٔ چک قابل تعقیب نیست و دارنده باید ظرف شش ماه از تاریخ صدور چک برای وصول آن به بانک مراجعه یا ظرف شش ماه از تاریخ صدور گواهینامهٔ عدم پرداخت شکایت کیفری مطرح کند، در غیر این صورت دیگر حق شکایت کیفری نخواهد داشت."),
    (12, "هرگاه پیش از صدور حکم قطعی، شاکی گذشت کند یا متهم وجه چک و خسارت تاخیر تادیه را نقداً پرداخت یا در صندوق دادگستری تودیع کند، دادگاه قرار موقوفی تعقیب صادر می‌کند؛ پس از صدور حکم قطعی نیز محکوم‌علیه با پرداخت وجه، فقط ملزم به پرداخت یک‌سوم جزای نقدی باقی‌مانده است."),
    (13, "در موارد زیر صادرکنندهٔ چک قابل تعقیب کیفری نیست: الف) چک سفید‌امضا صادر شده باشد؛ ب) در متن چک وصول وجه منوط به تحقق شرطی شده باشد؛ ج) در متن چک قید شده باشد که چک بابت تضمین انجام معامله یا تعهدی است؛ د) بدون قید در متن چک ثابت شود که چک بابت تضمین یا تحقق شرط صادر شده است؛ هـ) چک بدون تاریخ باشد یا تاریخ واقعی صدور آن مقدم بر تاریخ مندرج در چک باشد."),
    (14, "صادرکننده یا ذی‌نفع می‌تواند در صورت مفقود شدن، سرقت، جعل چک یا تحصیل آن از طریق کلاهبرداری یا خیانت در امانت، کتباً دستور عدم پرداخت به بانک بدهد؛ در صورتی که خلاف ادعای وی ثابت شود، به پرداخت کلیهٔ خسارات وارده به دارندهٔ چک محکوم می‌شود."),
    (15, "دارندهٔ چک می‌تواند وجه چک و ضرر و زیان ناشی از عدم پرداخت را ضمن شکایت کیفری، از دادگاه کیفری رسیدگی‌کننده مطالبه کند."),
    (16, "رسیدگی دادسراها و دادگاه‌ها به شکایات و دعاوی مربوط به چک، فوری و خارج از نوبت به عمل می‌آید."),
    (17, "در جرائم موضوع این قانون، وجود چک در ید صادرکننده دلیل بر پرداخت وجه آن و انصراف شاکی از شکایت تلقی می‌شود، مگر آنکه خلاف آن ثابت شود."),
    (18, "مرجع رسیدگی‌کننده می‌تواند به تقاضای دارندهٔ چک، قرار تامین خواسته متناسب صادر کند."),
    (19, "هرگاه چک به وکالت یا نمایندگی از صاحب حساب صادر شود، صادرکننده و صاحب حساب متضامناً مسئول پرداخت وجه چک هستند؛ مسئولیت کیفری متوجه صادرکننده است مگر ثابت شود عدم پرداخت مستند به عمل صاحب حساب یا وکیل بعدی اوست."),
    (20, "مسئولیت مدنی پشت‌نویسان چک تابع قوانین عام مربوط به اسناد تجاری (برات و سفته) است."),
    (21, "بانک‌ها مکلف‌اند حساب اشخاصی را که بیش از یک بار چک بی‌محل صادر کرده‌اند مسدود و تا سه سال از افتتاح حساب جاری جدید برای آنان خودداری کنند؛ بانک مرکزی موظف به ایجاد سامانهٔ یکپارچهٔ نظارت بر این محدودیت است."),
    ("21-mokarrar", "بانک مرکزی مکلف است: ۱) اشخاص ورشکسته و صادرکنندگان چک برگشتی را از دریافت دسته‌چک محروم کند؛ ۲) سامانه‌های صیاد و چکاوک را به‌روزرسانی کند؛ ۳) انتقال چک را منوط به ثبت در سامانهٔ مربوط کند (ماده ۲۱ مکرر)."),
    (22, "آخرین نشانی صادرکننده در بانک محال‌علیه اقامتگاه قانونی او محسوب می‌شود؛ در صورت عدم شناسایی متهم، گواهی مامور ابلاغ به‌منزلهٔ ابلاغ محسوب و رسیدگی بدون احضار متهم ادامه می‌یابد."),
    (23, "دارندهٔ چک می‌تواند با ارائهٔ گواهینامهٔ عدم پرداخت، از دادگاه صالح تقاضای صدور اجراییه نسبت به کسری مبلغ چک و حق‌الوکالهٔ وکیل طبق تعرفهٔ قانونی کند، مشروط بر آنکه در متن چک، وصول وجه منوط به شرطی نشده، چک بابت تضمین معامله یا تعهد قید نشده و گواهینامهٔ عدم پرداخت به دلیل دستور عدم پرداخت موضوع ماده (۱۴) صادر نشده باشد. صادرکننده مکلف است ظرف ده روز مبلغ را بپردازد یا ترتیب پرداخت دهد؛ در غیر این صورت اجرا طبق قانون نحوهٔ اجرای محکومیت‌های مالی ادامه می‌یابد."),
    (24, "تخلف کارکنان و مدیران شعب بانک‌ها از تکالیف مقرر در این قانون، مشمول مجازات‌های مندرج در قانون رسیدگی به تخلفات اداری است و رسیدگی به آن در صلاحیت بانک مرکزی است."),
]


def _get(url: str):
    with urllib.request.urlopen(url, timeout=15) as r:
        return json.loads(r.read().decode("utf-8"))


def _post(url: str, body: dict):
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def _put(url: str, body: dict):
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="PUT")
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def ensure_collection() -> None:
    try:
        info = _get(f"{QDRANT_URL}/collections/{COLLECTION}")
        print(f"[v2] collection exists: {info['result']['points_count']} points")
        return
    except urllib.error.HTTPError as exc:  # type: ignore[name-defined]
        if exc.code != 404:
            raise
    print(f"[v2] creating collection {COLLECTION} (size={VECTOR_SIZE}, cosine)")
    _put(f"{QDRANT_URL}/collections/{COLLECTION}", {
        "vectors": {"size": VECTOR_SIZE, "distance": "Cosine"},
    })


def embed_texts(texts: list[str]) -> list[list[float]]:
    from sentence_transformers import SentenceTransformer

    from output_apps.generated_modules.smartjudge.legal_graph.embed_revisions import (
        resolve_embed_revision,
        safetensors_kwargs,
    )

    print("[v2] loading BAAI/bge-m3 (local, CPU) ...")
    model_name = "BAAI/bge-m3"
    revision = resolve_embed_revision(model_name)
    model = SentenceTransformer(
        model_name,
        revision=revision,
        trust_remote_code=False,
        model_kwargs=safetensors_kwargs(model_name),
    )
    vectors = model.encode(texts, normalize_embeddings=True, show_progress_bar=True)
    return [v.tolist() for v in vectors]


def build_points() -> list[dict]:
    texts = []
    metas = []
    for article_no, text in CHEQUE_LAW_ARTICLES:
        label = f"ماده {article_no}" if not isinstance(article_no, str) else f"ماده {article_no.replace('-mokarrar', ' مکرر')}"
        full_text = f"{label} قانون صدور چک (اصلاحی ۱۳۹۷): {text}"
        texts.append(full_text)
        content_hash = hashlib.md5(full_text.encode("utf-8")).hexdigest()
        metas.append({
            "law_name": "قانون صدور چک (اصلاحی ۱۳۹۷)",
            "law_type": "COMMERCIAL",
            "article_no": str(article_no),
            "article_label": label,
            "chapter": None,
            "approval_date": "1397-08-13",
            "status": "VALID",
            "is_active": True,
            "source_url": SOURCE_URL,
            "source_note": "paraphrase pending verbatim replacement from qavanin.ir/rc.majlis.ir",
            "text": full_text,
            "title": f"قانون صدور چک - {label}",
            "category": "COMMERCIAL",
            "content_hash": content_hash,
            "scope_tags": ["commercial", "cheque", "sayad"],
        })

    print("[v2] embedding {} articles ...".format(len(texts)))
    vectors = embed_texts(texts)

    points = []
    for meta, vector in zip(metas, vectors):
        point_id = str(uuid.uuid5(NAMESPACE, meta["content_hash"]))
        points.append({"id": point_id, "vector": vector, "payload": meta})
    return points


def upsert(points: list[dict]) -> None:
    resp = _put(f"{QDRANT_URL}/collections/{COLLECTION}/points?wait=true", {"points": points})
    print("[v2] upsert result:", resp.get("status"))


def main() -> None:
    ensure_collection()
    points = build_points()
    upsert(points)
    info = _get(f"{QDRANT_URL}/collections/{COLLECTION}")
    print(f"[v2] {COLLECTION} now has {info['result']['points_count']} points")


if __name__ == "__main__":
    main()
