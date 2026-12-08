import pytest

from max_speech.languages import primary_language, whisper_language


@pytest.mark.parametrize(
    "value,expected",
    [
        ("zh-CN", "zh"),
        ("en_US", "en"),
        (" FR ", "fr"),
        ("nb-NO", "no"),
        ("nb", "no"),
        ("iw-IL", "he"),
        ("in_ID", "id"),
        ("ji", "yi"),
        ("nn-NO", "nn"),
        ("xx", "xx"),
        ("", None),
        (None, None),
    ],
)
def test_primary_language(value, expected):
    assert primary_language(value) == expected


@pytest.mark.parametrize(
    "value,expected",
    [("nb-NO", "no"), ("iw", "he"), ("in", "id"), ("ji", "yi"), ("en-GB", "en"), ("xx", None), ("", None)],
)
def test_whisper_language_maps_codes_phones_send(value, expected):
    assert whisper_language(value) == expected
