"""Language codes Whisper understands, so the API can validate hints without importing an engine library."""

from __future__ import annotations

# The 99 original codes plus Cantonese (yue), which large-v3 added.
WHISPER_LANGUAGES = (
    "en",
    "zh",
    "de",
    "es",
    "ru",
    "ko",
    "fr",
    "ja",
    "pt",
    "tr",
    "pl",
    "ca",
    "nl",
    "ar",
    "sv",
    "it",
    "id",
    "hi",
    "fi",
    "vi",
    "he",
    "uk",
    "el",
    "ms",
    "cs",
    "ro",
    "da",
    "hu",
    "ta",
    "no",
    "th",
    "ur",
    "hr",
    "bg",
    "lt",
    "la",
    "mi",
    "ml",
    "cy",
    "sk",
    "te",
    "fa",
    "lv",
    "bn",
    "sr",
    "az",
    "sl",
    "kn",
    "et",
    "mk",
    "br",
    "eu",
    "is",
    "hy",
    "ne",
    "mn",
    "bs",
    "kk",
    "sq",
    "sw",
    "gl",
    "mr",
    "pa",
    "si",
    "km",
    "sn",
    "yo",
    "so",
    "af",
    "oc",
    "ka",
    "be",
    "tg",
    "sd",
    "gu",
    "am",
    "yi",
    "lo",
    "uz",
    "fo",
    "ht",
    "ps",
    "tk",
    "nn",
    "mt",
    "sa",
    "lb",
    "my",
    "bo",
    "tl",
    "mg",
    "as",
    "tt",
    "haw",
    "ln",
    "ha",
    "ba",
    "jw",
    "su",
    "yue",
)


# Codes phones send that Whisper spells differently: Norwegian Bokmål (the default Norwegian locale,
# nb-NO) is Whisper's "no", and Android still reports the pre-1989 ISO 639 codes for Hebrew,
# Indonesian and Yiddish.
_ALIASES = {"nb": "no", "iw": "he", "in": "id", "ji": "yi"}


def primary_language(value: str | None) -> str | None:
    """`zh-CN` -> `zh`, `en_US` -> `en`, `nb-NO` -> `no`; None for an empty value."""
    if not value:
        return None
    primary = value.strip().replace("_", "-").split("-", 1)[0].lower()
    return _ALIASES.get(primary, primary) or None


def whisper_language(value: str | None) -> str | None:
    """The normalised code if Whisper knows it, otherwise None."""
    code = primary_language(value)
    return code if code in WHISPER_LANGUAGES else None
