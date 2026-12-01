"""Tests for the pure parsing/change-detection helpers in proclaim_lib.

These need no real Proclaim DB: a tiny fake stands in for ProclaimDB.get_service_item.
"""

import json
import unicodedata

from proclaim_lib import (
    dotnet_ticks_to_unix_seconds,
    modified_to_unix_seconds,
    parse_item_original,
    parse_item_translation,
    existing_translation_text,
    slides_hash,
    service_item_signatures,
    build_seed_pairs,
    normalize_slide_text,
    slide_translation_key,
    section_key,
    split_into_song_sections,
    get_slides_in_order,
)


def richtext(lines):
    """Build a Proclaim rich-text XML fragment: one <Paragraph> per line."""
    parts = []
    for line in lines:
        if line == '':
            parts.append('<Paragraph Language="en-US" Margin="0,0,0,0" />')
        else:
            parts.append(
                f'<Paragraph Language="en-US" Margin="0,0,0,0"><Run Text="{line}" /></Paragraph>'
            )
    return ''.join(parts)


class FakeDB:
    """Maps de-hyphenated service item id -> a ServiceItems row dict."""

    def __init__(self, items):
        self.items = items

    def get_service_item(self, item_id):
        return self.items.get(item_id)


def content_item(main_lines=None, translation_lines=None, kind='Content', title='Call to Worship'):
    content = {}
    if main_lines is not None:
        content['_richtextfield:Main Content'] = richtext(main_lines)
    if translation_lines is not None:
        content['slideOutput:0:RichTextXml'] = richtext(translation_lines)
    return {'ServiceItemKind': kind, 'Title': title, 'Content': json.dumps(content)}


def test_parse_item_original_splits_main_content_on_delimiters():
    db = FakeDB({'item1': content_item(main_lines=['Slide one', '--', 'Slide two'])})
    item = parse_item_original(db, 'item1')
    assert item is not None
    assert item.slides == ['Slide one', 'Slide two']
    assert item.itemKind == 'Content'


def test_doesnt_split_on_triple_hyphens():
    db = FakeDB({'item1': content_item(main_lines=['Line one', '---', 'Line two'])})
    item = parse_item_original(db, 'item1')
    assert item is not None
    assert item.slides == ['Line one \n--- \nLine two']
    assert item.itemKind == 'Content'


def test_doesnt_split_on_hyphens_at_eol():
    db = FakeDB({'item1': content_item(main_lines=['Line one--', 'Line two'])})
    item = parse_item_original(db, 'item1')
    assert item is not None
    assert item.slides == ['Line one-- \nLine two']
    assert item.itemKind == 'Content'



def test_parse_item_original_blank_for_image_slideshow():
    db = FakeDB({'img1': content_item(kind='ImageSlideshow', title='Slideshow')})
    item = parse_item_original(db, 'img1')
    assert item is not None
    assert item.slides == ['']


def test_parse_item_original_missing_main_content_returns_none():
    db = FakeDB({'item1': content_item(translation_lines=['Diapositive un'])})
    assert parse_item_original(db, 'item1') is None


def test_parse_item_original_uses_main_not_translation_screen():
    db = FakeDB({
        'item1': content_item(
            main_lines=['English one', '--', 'English two'],
            translation_lines=['Trad un', '--', 'Trad deux'],
        )
    })
    item = parse_item_original(db, 'item1')
    assert item.slides == ['English one', 'English two']


def test_parse_item_translation_still_reads_translation_screen():
    db = FakeDB({
        'item1': content_item(
            main_lines=['English one'],
            translation_lines=['Trad un', '--', 'Trad deux'],
        )
    })
    item = parse_item_translation(db, 'item1', translation_screen_idx=1)
    assert item.slides == ['Trad un', 'Trad deux']


def test_existing_translation_text_joins_translation_screen():
    db = FakeDB({
        'item1': content_item(
            main_lines=['English one'],
            translation_lines=['Trad un', '--', 'Trad deux'],
        )
    })
    assert existing_translation_text(db, 'item1', translation_screen_idx=1) == 'Trad un\n\nTrad deux'


def test_existing_translation_text_none_without_translation_screen():
    db = FakeDB({'item1': content_item(main_lines=['English one'])})
    assert existing_translation_text(db, 'item1', translation_screen_idx=1) is None


def test_existing_translation_text_none_for_blank_item():
    db = FakeDB({'img1': content_item(kind='ImageSlideshow', title='Slideshow')})
    assert existing_translation_text(db, 'img1', translation_screen_idx=1) is None


def test_slides_hash_is_stable_and_sensitive():
    assert slides_hash(['a', 'b']) == slides_hash(['a', 'b'])
    assert slides_hash(['a', 'b']) != slides_hash(['a', 'b', 'c'])
    # Boundary between slides matters: ['a','b'] != ['ab']
    assert slides_hash(['a', 'b']) != slides_hash(['ab'])


def test_service_item_signatures_summarizes_order_and_revisions():
    onair = {
        'serviceItems': [
            {
                'id': 'i1',
                'title': 'Call to Worship',
                'kind': 'Content',
                'slides': [{'localRevision': 111, 'index': 0}, {'localRevision': 222, 'index': 1}],
            },
            {'id': 'i2', 'title': 'Song', 'kind': 'SongLyrics', 'slides': []},
        ]
    }
    sigs = service_item_signatures(onair)
    assert [s['id'] for s in sigs] == ['i1', 'i2']
    assert sigs[0]['revision'] == '111|222'
    assert sigs[1]['revision'] == ''
    assert sigs[0]['max_revision'] == 222
    assert sigs[1]['max_revision'] is None


def test_service_item_signatures_max_revision_ignores_non_numbers():
    onair = {'serviceItems': [
        {'id': 'i1', 'slides': [{'localRevision': 5}, {}, {'localRevision': 'x'}, {'localRevision': True}]},
    ]}
    assert service_item_signatures(onair)[0]['max_revision'] == 5


def test_dotnet_ticks_to_unix_seconds_rounds_down_to_match_modified():
    # Real pair from an edit on 2026-11-16: revision 22:11:40.574 was written as
    # Modified "2026-11-16T22:11:40Z", so both have to land on the same second.
    modified = modified_to_unix_seconds('2026-11-16T22:11:40Z')
    revision = 621355968000000000 + (modified * 10_000_000) + 5_740_000  # + 0.574 s
    assert dotnet_ticks_to_unix_seconds(revision) == modified
    assert dotnet_ticks_to_unix_seconds(621355968000000000) == 0


def test_modified_to_unix_seconds_variants():
    assert modified_to_unix_seconds('1970-01-01T00:00:10Z') == 10
    assert modified_to_unix_seconds('1970-01-01T00:00:10') == 10  # no offset: UTC
    assert modified_to_unix_seconds('1970-01-01T01:00:10+01:00') == 10
    assert modified_to_unix_seconds('') is None
    assert modified_to_unix_seconds('not a time') is None
    assert modified_to_unix_seconds(None) is None


def test_parse_item_original_carries_the_rows_modified():
    row = content_item(main_lines=['Hello'])
    row['Modified'] = '2026-11-16T22:11:40Z'
    blank = {'ServiceItemKind': 'ImageSlideshow', 'Title': 'Photos', 'Content': '{}',
             'Modified': '2026-10-14T15:59:56Z'}
    db = FakeDB({'item1': row, 'item2': blank})
    assert parse_item_original(db, 'item1').modified == '2026-11-16T22:11:40Z'
    assert parse_item_original(db, 'item2').modified == '2026-10-14T15:59:56Z'


def test_build_seed_pairs_aligns_equal_length_lists():
    pairs = build_seed_pairs(['Hello', 'World'], ['Bonjour', 'Monde'])
    assert pairs == [('Hello', 'Bonjour'), ('World', 'Monde')]


def test_build_seed_pairs_returns_none_on_length_mismatch():
    assert build_seed_pairs(['a', 'b'], ['x']) is None


def test_build_seed_pairs_skips_empty_pairs():
    pairs = build_seed_pairs(['Hello', ''], ['Bonjour', ''])
    assert pairs == [('Hello', 'Bonjour')]


def test_normalize_slide_text_matches_ts_behavior():
    # Surrounding blank lines trimmed, internal breaks kept.
    assert normalize_slide_text('\n\nLine one\nLine two\n\n') == 'Line one\nLine two'
    # Trailing whitespace per line stripped; CRLF normalized.
    assert normalize_slide_text('Line one  \r\nLine two\t') == 'Line one\nLine two'
    # NFC normalization: a decomposed e + combining acute accent collapses to one code point.
    decomposed = 'e' + '́'
    assert normalize_slide_text(decomposed) == unicodedata.normalize('NFC', decomposed)
    assert len(normalize_slide_text(decomposed)) == 1


def test_slide_translation_key_combines_language_and_normalized_text():
    assert slide_translation_key('French', '  Bonjour  ') == 'French:Bonjour'
    assert slide_translation_key('French', 'Bonjour\n') == slide_translation_key('French', 'Bonjour')


def song_item(title_settings, lyrics_lines=('Verse 1', 'Amazing grace', '', 'Chorus', 'My chains are gone')):
    content = {'_richtextfield:Lyrics': richtext(list(lyrics_lines)), 'SongDisplayTitle': 'Amazing Grace'}
    content.update(title_settings)
    return {'ServiceItemKind': 'SongLyrics', 'Title': 'Amazing Grace', 'Content': json.dumps(content)}


def song_slides(title_settings):
    return parse_item_original(FakeDB({'song1': song_item(title_settings)}), 'song1').slides


def test_song_title_slide_first_when_title_slide_is_title():
    assert song_slides({'ShowTitle': 'true', 'TitleSlide': 'Title'}) == [
        'Amazing Grace', 'Amazing grace', 'My chains are gone',
    ]


def test_song_title_slide_last_when_title_slide_is_final():
    assert song_slides({'ShowTitle': 'true', 'TitleSlide': 'Final'}) == [
        'Amazing grace', 'My chains are gone', 'Amazing Grace',
    ]


def test_song_has_no_title_slide_when_show_title_is_off():
    assert song_slides({'ShowTitle': 'false', 'TitleSlide': 'Title'}) == [
        'Amazing grace', 'My chains are gone',
    ]


def test_song_has_no_title_slide_when_title_overlays_lyrics():
    for mode in ('FirstLyric', 'Every'):
        assert song_slides({'ShowTitle': 'true', 'TitleSlide': mode}) == [
            'Amazing grace', 'My chains are gone',
        ]


# --- Song section labels: lyrics headers and CustomOrderSequence tokens must agree. ---
# The order strings below are modeled on real ones from the Proclaim DB.

def ordered_slides(lyrics: str, order: str):
    return get_slides_in_order(split_into_song_sections(lyrics), order)


def test_section_key_reduces_every_spelling_of_a_section_to_one_key():
    for spelling in ('C', 'c1', 'Chorus', 'chorus 1', 'Chorus\xa01', '{C1}', 'Chorus 1:', 'CHORUS  01'):
        assert section_key(spelling) == 'chorus 1', spelling
    assert section_key('E') == 'ending 1'
    assert section_key('Pc2') == 'pre-chorus 2'
    assert section_key('Prechorus 1') == section_key('Pre-chorus') == 'pre-chorus 1'
    assert section_key('3') == 'verse 3'
    assert section_key('Spanish v2') == section_key('{Spanish V2}') == 'spanish v 2'


# Each order below differs from the order the sections are written in and repeats
# sections, so a parser that only dropped the header lines and kept the lyrics in
# written order would fail every one of them.

def test_order_interleaves_and_repeats_sections():
    # The common shape: verses written first, the chorus once after them.
    # The chorus has two slides, and every repeat must bring both.
    lyrics = (
        'Verse 1\namazing grace\n\n'
        'Verse 2\ntwas grace\n\n'
        'Verse 3\nthrough many dangers\n\n'
        'Chorus\nthis is the chorus\n\nthis is the second line of the chorus\n\n'
        'Ending\namen'
    )
    chorus = ['this is the chorus', 'this is the second line of the chorus']
    assert ordered_slides(lyrics, '1, C, 2, C, 3, C, C, E, E') == [
        'amazing grace', *chorus,
        'twas grace', *chorus,
        'through many dangers', *chorus, *chorus,
        'amen', 'amen',
    ]


def test_e_in_the_order_is_the_ending():
    lyrics = 'Ending\namen\n\nVerse 1\namazing grace\n\nVerse 2\ntwas grace'
    assert ordered_slides(lyrics, '1, E, 2, E, E') == ['amazing grace', 'amen', 'twas grace', 'amen', 'amen']


def test_bare_name_in_the_order_finds_an_unnumbered_header():
    # "Vamp" / "Chorus ending" in the order; the lyrics header has no number either.
    lyrics = 'Vamp\nsing it again\n\nChorus 1\nhallelujah\n\nChorus Ending\nforever'
    assert ordered_slides(lyrics, 'C1, Vamp, C1, Vamp, Vamp, Chorus ending') == [
        'hallelujah', 'sing it again', 'hallelujah', 'sing it again', 'sing it again', 'forever',
    ]


def test_braced_abbreviated_headers_match_abbreviated_order():
    lyrics = '{V1}\nholy holy\n\n{Spanish V2}\nsanto\n\n{PC1}\nlift your eyes'
    assert ordered_slides(lyrics, 'Pc1, V1, Pc1, Spanish v2, Pc1') == [
        'lift your eyes', 'holy holy', 'lift your eyes', 'santo', 'lift your eyes',
    ]


def test_prechorus_header_starts_its_own_section():
    # Before the fix "Prechorus" wasn't a header, so its lines joined the verse above.
    lyrics = 'Verse 1\nholy holy\n\nPrechorus 1\nlift your eyes\n\nChorus 1\nhallelujah'
    assert ordered_slides(lyrics, 'Verse 1, Prechorus 1, C1, Prechorus 1, C1, C1') == [
        'holy holy', 'lift your eyes', 'hallelujah', 'lift your eyes', 'hallelujah', 'hallelujah',
    ]


def test_b_is_the_bridge_when_the_song_has_one():
    lyrics = 'Verse 1\nholy holy\n\nBridge\nlift your eyes\n\nBridge 2\nhallelujah'
    assert ordered_slides(lyrics, 'B2, 1, B, B2, B1, 1') == [
        'hallelujah', 'holy holy', 'lift your eyes', 'hallelujah', 'lift your eyes', 'holy holy',
    ]


def test_b_without_a_bridge_is_a_blank_slide_and_blank_is_blank():
    lyrics = 'Verse 1\nholy holy'
    assert ordered_slides(lyrics, '1, B, Blank, 1') == ['holy holy', '', '', 'holy holy']


def test_trailing_comma_in_the_order_is_ignored():
    lyrics = 'Verse 1\nholy holy\n\nVerse 2\nlift your eyes'
    assert ordered_slides(lyrics, '2, 1, 2,') == ['lift your eyes', 'holy holy', 'lift your eyes']
