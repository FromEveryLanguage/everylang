"""
Shared library for interacting with Proclaim presentation data.

Provides:
- Database discovery and access (PresentationManager.db)
- Rich text XML decoding
- Slide/section parsing and ordering
- Translation screen detection
- Service item parsing
"""

import hashlib
import json
import logging
import sqlite3
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Main/original-language content keys per item kind (the non-translation screen).
MAIN_CONTENT_KEYS = {
    'SongLyrics': '_richtextfield:Lyrics',
    'Content': '_richtextfield:Main Content',
    'BiblePassage': '_richtextfield:Passage',
}

# Item kinds / titles that render as a blank slide (no translatable text).
# 'Grouping' is an image-slideshow grouping container - no translatable text.
BLANK_ITEM_KINDS = ['ImageSlideshow', 'Grouping']
BLANK_ITEM_TITLES = ['blank', 'ncf slide', 'offering slide']

from lxml import etree

logger = logging.getLogger(__name__)


@dataclass
class ServiceItemWithSlides:
    itemId: str
    title: str
    slides: List[str]
    itemKind: str
    # The row's ``Modified`` column as read (ISO-8601 UTC, whole seconds), or None. It is
    # the evidence that the row has caught up with an edit the API already reported; see
    # ``modified_to_unix_seconds``.
    modified: Optional[str] = None


# .NET ticks (100 ns since 0001-01-01) at the Unix epoch.
_DOTNET_TICKS_AT_UNIX_EPOCH = 621355968000000000


def dotnet_ticks_to_unix_seconds(ticks: int) -> int:
    """Convert a Proclaim ``localRevision`` (.NET ticks) to whole Unix seconds, rounded down.

    Rounded down because ``ServiceItems.Modified`` only has whole seconds: an edit whose
    revision is 22:11:40.574 is written with Modified 22:11:40.
    """
    return (ticks - _DOTNET_TICKS_AT_UNIX_EPOCH) // 10_000_000


def modified_to_unix_seconds(raw: Any) -> Optional[int]:
    """Parse a ``ServiceItems.Modified`` value (e.g. ``"2026-11-16T22:11:40Z"``) to Unix
    seconds, or None if it's missing or unparseable. A value with no offset is taken as UTC."""
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = datetime.fromisoformat(raw.strip())
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp())


def find_presentation_db() -> str:
    """Find the most recently modified Proclaim presentation database file."""
    if (path := Path.home() / 'Library' / 'Application Support' / 'Proclaim' / 'Data').exists():
        proclaim_root = path
    elif (path := Path.home() / 'AppData' / 'Local' / 'Proclaim' / 'Data').exists():
        proclaim_root = path
    else:
        raise FileNotFoundError('Proclaim data directory not found.')

    db_files = list(proclaim_root.glob('*/PresentationManager/PresentationManager.db'))
    if not db_files:
        raise FileNotFoundError('No PresentationManager.db files found.')

    return str(max(db_files, key=lambda p: p.stat().st_mtime))


def decode_richtext_xml(xml: str) -> str:
    """
    Decode the rich text XML from Proclaim into plain text.

    The basic XML format is:
    <Paragraph Language="en-US" Margin="0,0,0,0">
        <Run Text="I love You Lord" />
    </Paragraph>
    """
    result = ''
    root = etree.fromstring('<Song>' + xml + '</Song>', parser=None)
    for paragraph in root:
        runs = paragraph.findall('Run')
        for run in runs:
            result += run.attrib['Text'] + ' '
        result += '\n'
    return result


def split_into_slides(text: str) -> List[str]:
    """Split the text into sections based on blank lines or --."""
    lines = text.strip().splitlines()
    explicitly_delimited = any(line.strip() == '--' for line in lines)
    sections = ['']
    for line in lines:
        line_stripped = line.strip()
        is_slide_break = (line_stripped == '' and not explicitly_delimited) or (line_stripped == '--')
        if is_slide_break:
            sections.append('')
        else:
            sections[-1] += line + '\n'

    return [
        section.strip()
        for section in sections
        if section.strip() != ''
        and not (section.startswith('{Credits}') or section.startswith('{Source}'))
    ]


# Song section labels appear in two places that must agree: as headers in the lyrics
# ("Verse 1", "Chorus", "{PC1}") and as tokens in CustomOrderSequence ("1, C, 2, C, E").
# Both are reduced to one key by `section_key`, so a spelling is either understood on
# both sides or on neither; there is no second table of names to keep in step.

# Header words that start a section in the lyrics. Matched as a prefix of a line that
# follows a blank line, so only whole words belong here: a one-letter abbreviation would
# turn any lyric line starting with that letter into a header.
SECTION_HEADER_NAMES = (
    'verse', 'chorus', 'pre-chorus', 'prechorus', 'pre chorus', 'bridge', 'tag', 'title',
    'interlude', 'vamp', 'ending', 'intro', 'outro', 'breakdown', 'instrumental',
    'refrain', 'misc',
)

# Other spellings of a section name -> the name a key is built from. Applied to both
# headers and order tokens. The empty name is a bare number in the order ("1, C, 2").
SECTION_NAME_ALIASES = {
    '': 'verse',
    'v': 'verse',
    'c': 'chorus',
    'p': 'pre-chorus',
    'pc': 'pre-chorus',
    'prechorus': 'pre-chorus',
    'pre chorus': 'pre-chorus',
    'b': 'bridge',
    't': 'tag',
    'e': 'ending',
    'i': 'interlude',
}


def section_key(label: str) -> str:
    """Reduce a section header or an order token to the key its section is stored under.

    Case, spacing (including non-breaking spaces) and a trailing colon are ignored, an
    abbreviation is expanded, and a missing number means 1: "C", "Chorus", "chorus 1"
    and "{C1}" all give "chorus 1".
    """
    text = ' '.join(label.strip().strip('{}').replace(':', ' ').lower().split())
    name, number = text, '1'
    digits = len(text) - len(text.rstrip('0123456789'))
    if digits:
        name, number = text[:-digits].strip(), str(int(text[-digits:]))
    return f"{SECTION_NAME_ALIASES.get(name, name)} {number}"


def split_into_song_sections(text: str) -> Dict[Optional[str], List[str]]:
    """
    Split the song text into labeled sections, keyed by `section_key`.
    A header is a line starting with one of SECTION_HEADER_NAMES, or a {braced} label.
    Lines before the first header are filed under None.
    """
    sections: Dict[Optional[str], List[str]] = {}
    current_section_key = None
    for line in (line.strip() for line in text.splitlines()):
        lower = line.lower()
        if lower.startswith(SECTION_HEADER_NAMES) or (line.startswith('{') and line.endswith('}')):
            current_section_key = section_key(line)
        else:
            sections.setdefault(current_section_key, []).append(line)

    return {
        key: split_into_slides('\n'.join(lines))
        for key, lines in sections.items()
    }


def get_slides_in_order(slide_sections: Dict[Optional[str], List[str]], order_str: str) -> List[str]:
    """Decode the CustomOrderSequence string into the slides in order."""
    if order_str.strip() == '':
        return [slide for section in slide_sections.values() for slide in section]

    slides: List[str] = []
    for token in order_str.split(','):
        token = token.strip()
        if token == '':
            continue  # a stray or trailing comma
        if token.lower() == 'blank':
            slides.append('')
            continue
        key = section_key(token)
        if key in slide_sections:
            slides.extend(slide_sections[key])
        elif token.rstrip('0123456789').strip().lower() == 'b':
            # B is Bridge when the song has one; otherwise it's a blank slide.
            slides.append('')
        else:
            logger.warning(f"Label '{key}' ({token}) not found in slide sections.")

    return slides


def get_translation_screen_idx(presentation_content: dict) -> Optional[int]:
    """Get the index of the translation screen from VirtualScreens."""
    virtual_screens = json.loads(presentation_content.get('VirtualScreens') or '[]')
    slide_screens = [s for s in virtual_screens if s['outputKind'] in ['Slides', 'SlidesAlternateContent']]

    for idx, screen in enumerate(slide_screens):
        if any(lang in screen['name'] for lang in ['French', 'Haitian']):
            return idx

    return None


def get_slide_screen_indices(presentation_content: dict) -> tuple:
    """Get greenscreen and translation screen indices.

    Returns (greenscreen_idx_or_None, translation_idx).
    Raises ValueError if translation screen count != 1.
    """
    virtual_screens = json.loads(presentation_content.get('VirtualScreens') or '[]')
    slide_screens = [s for s in virtual_screens if s['outputKind'] in ['Slides', 'SlidesAlternateContent']]

    greenscreen_idx = next(
        (i for i, screen in enumerate(slide_screens) if screen['name'] == 'Green Screen'),
        None
    )

    translation_indices = [
        i for i, screen in enumerate(slide_screens)
        if any(lang in screen['name'] for lang in ['French', 'Haitian'])
    ]
    if len(translation_indices) != 1:
        raise ValueError(f"Expected one translation screen, found {len(translation_indices)}")

    return greenscreen_idx, translation_indices[0]


class ProclaimDB:
    """Access layer for the Proclaim PresentationManager database."""

    def __init__(self, db_path: Optional[str] = None):
        self.db_path = db_path or find_presentation_db()

    def connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.db_path)

    def get_service_item(self, item_id: str) -> Optional[Dict[str, Any]]:
        """Get a service item by its ID."""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT * FROM ServiceItems WHERE ServiceItemId = ?", (item_id,))
            row = cursor.fetchone()
            if row is None:
                return None
            return dict(zip([col[0] for col in cursor.description], row))

    def get_presentation(self, presentation_id: str) -> Optional[Dict[str, Any]]:
        """Get presentation data from the database."""
        presentation_id = presentation_id.replace('-', '')
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            cursor.execute(
                "SELECT PresentationId, DateGiven, Content FROM Presentations WHERE PresentationId = ?",
                (presentation_id,)
            )
            row = cursor.fetchone()
            if row is None:
                return None
            return {
                'id': row[0],
                'date_given': row[1],
                'content': json.loads(row[2])
            }

    def get_presentations(self, limit: int = 10) -> List[Dict[str, Any]]:
        """Get recent presentations."""
        with sqlite3.connect(self.db_path) as conn:
            rows = conn.execute(
                '''
                SELECT PresentationId, DateGiven, Title, Content
                FROM Presentations
                WHERE DateGiven > "2024-01-01" AND Title NOT LIKE "INCORRECT%"
                ORDER BY DateGiven DESC
                LIMIT ?
                ''', (limit,)
            ).fetchall()

        return [
            {
                'id': row[0],
                'date_given': row[1],
                'title': row[2],
                'content': json.loads(row[3])
            }
            for row in rows
        ]


def get_slides_for_song(content: dict, content_key: str = '_richtextfield:Lyrics') -> List[str]:
    """Get the slides for a song item."""
    text = decode_richtext_xml(content[content_key])
    return split_into_slides(text)


def is_blank_item(item_kind: str, item_title: str) -> bool:
    """Whether an item renders as a blank slide (image slideshow, offering, etc.)."""
    return item_kind in BLANK_ITEM_KINDS or item_title.lower() in BLANK_ITEM_TITLES


def _slides_from_source_xml(item_kind: str, content: dict, source_xml: str) -> List[str]:
    """Decode and split a rich-text source field into ordered slides for an item.

    Songs are split into labeled sections and ordered by CustomOrderSequence; other
    kinds split on blank lines / explicit ``--`` delimiters.
    """
    source_text = decode_richtext_xml(source_xml)

    if item_kind == 'SongLyrics':
        sections = split_into_song_sections(source_text)
        order_str = content.get('CustomOrderSequence') or ''
        slides = get_slides_in_order(sections, order_str)
        # Proclaim only renders a separate title slide when ShowTitle is on and TitleSlide
        # is "Title" (before the lyrics) or "Final" (after them); the other modes add no slide
        # of their own. Adding one unconditionally shifted
        # every slide index by one against what was on screen.
        if (title := content.get('SongDisplayTitle')) and content.get('ShowTitle') == "true":
            if content.get('TitleSlide') == 'Title':
                slides.insert(0, title)
            elif content.get('TitleSlide') == 'Final':
                slides.append(title)
        return slides

    return split_into_slides(source_text)


def parse_item_translation(
    db: ProclaimDB,
    item_id: str,
    translation_screen_idx: int,
) -> Optional[ServiceItemWithSlides]:
    """Extract translated slides for any item type."""
    service_item = db.get_service_item(item_id.replace('-', ''))
    if not service_item:
        logger.warning(f"Service item {item_id} not found")
        return None

    content = json.loads(service_item['Content'])
    item_kind = service_item.get('ServiceItemKind') or 'Unknown'
    item_title = service_item.get('Title') or 'Unknown'

    if is_blank_item(item_kind, item_title):
        logger.info(f"Showing blank item: {item_title}")
        return ServiceItemWithSlides(itemId=item_id, title=item_title, slides=[''], itemKind=item_kind)

    translation_key = f'slideOutput:{translation_screen_idx-1}:RichTextXml'

    # Try translation first, fall back to main content
    if translation_key in content:
        source_xml = content[translation_key]
    else:
        fallback_key = MAIN_CONTENT_KEYS.get(item_kind)
        if fallback_key and fallback_key in content:
            logger.warning(f"No translation for {item_id}, falling back to main content")
            source_xml = content[fallback_key]
        else:
            logger.warning(f"No translation or main content found for {item_id}")
            return None

    slides = _slides_from_source_xml(item_kind, content, source_xml)
    return ServiceItemWithSlides(itemId=item_id, title=item_title, slides=slides, itemKind=item_kind)


def parse_item_original(db: ProclaimDB, item_id: str) -> Optional[ServiceItemWithSlides]:
    """Extract the original/main-language slides for an item (the source for translation).

    Unlike ``parse_item_translation``, this always reads the Main screen content, so
    the slides are the original-language text the LLM/library translate *from*.
    """
    service_item = db.get_service_item(item_id.replace('-', ''))
    if not service_item:
        logger.warning(f"Service item {item_id} not found")
        return None

    content = json.loads(service_item['Content'])
    item_kind = service_item.get('ServiceItemKind') or 'Unknown'
    item_title = service_item.get('Title') or 'Unknown'
    modified = service_item.get('Modified')

    if is_blank_item(item_kind, item_title):
        return ServiceItemWithSlides(
            itemId=item_id, title=item_title, slides=[''], itemKind=item_kind, modified=modified
        )

    main_key = MAIN_CONTENT_KEYS.get(item_kind)
    if not main_key or main_key not in content:
        logger.warning(f"No main content found for {item_id} (kind {item_kind})")
        return None

    slides = _slides_from_source_xml(item_kind, content, content[main_key])
    return ServiceItemWithSlides(
        itemId=item_id, title=item_title, slides=slides, itemKind=item_kind, modified=modified
    )


def normalize_slide_text(text: str) -> str:
    """Canonicalize slide text for use as a translation key.

    Must match the TypeScript ``normalizeSlideText`` exactly so keys written by this
    service line up with what the frontend reads: NFC, LF line endings, trailing
    whitespace stripped per line, surrounding blank lines trimmed, internal line
    breaks preserved.
    """
    text = unicodedata.normalize('NFC', text)
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    lines = [line.rstrip() for line in text.split('\n')]
    return '\n'.join(lines).strip()


def slide_translation_key(language: str, slide_text: str) -> str:
    """Content-addressed key combining language and normalized slide text."""
    return f"{language}:{normalize_slide_text(slide_text)}"


def existing_translation_text(
    db: ProclaimDB,
    item_id: str,
    translation_screen_idx: int,
) -> Optional[str]:
    """Return the decoded text of an item's existing translation screen, or None.

    Unlike ``parse_item_translation`` this does NOT fall back to the Main screen: if the
    item has no translation-screen field we return None (so we never feed the original
    language back as a "translation" reference). The text is returned joined, unsegmented
    — the LLM re-aligns it to the source slides.
    """
    service_item = db.get_service_item(item_id.replace('-', ''))
    if not service_item:
        return None

    content = json.loads(service_item['Content'])
    item_kind = service_item.get('ServiceItemKind') or 'Unknown'
    item_title = service_item.get('Title') or 'Unknown'
    if is_blank_item(item_kind, item_title):
        return None

    translation_key = f'slideOutput:{translation_screen_idx-1}:RichTextXml'
    if translation_key not in content:
        return None

    slides = _slides_from_source_xml(item_kind, content, content[translation_key])
    text = '\n\n'.join(slide for slide in slides if slide.strip())
    return text or None


def slides_hash(slides: List[str]) -> str:
    """Stable content hash of an item's slides, for detecting changes underneath us."""
    digest = hashlib.sha256()
    for slide in slides:
        digest.update(slide.encode('utf-8'))
        digest.update(b'\x00')
    return digest.hexdigest()


def service_item_signatures(onair_presentation: dict) -> List[Dict[str, Any]]:
    """Summarize the on-air service order with a per-item change signature.

    The signature combines the per-slide ``localRevision`` values Proclaim reports,
    so we can tell when an item's content changed without re-reading the DB.
    ``max_revision`` is the newest of them (.NET ticks), or None if none is a number: it
    is what the DB row's ``Modified`` has to reach before a re-read can be trusted.
    """
    items: List[Dict[str, Any]] = []
    for item in onair_presentation.get('serviceItems', []):
        slides = item.get('slides', []) or []
        revisions = [slide.get('localRevision', '') for slide in slides]
        numeric = [r for r in revisions if isinstance(r, int) and not isinstance(r, bool)]
        items.append({
            'id': item.get('id', ''),
            'title': item.get('title', ''),
            'kind': item.get('kind', ''),
            'revision': '|'.join(str(r) for r in revisions),
            'max_revision': max(numeric) if numeric else None,
        })
    return items


def build_seed_pairs(
    original_slides: List[str],
    translation_slides: List[str],
) -> Optional[List[Tuple[str, str]]]:
    """Align an item's original and existing-translation slides into pairs to seed the
    reviewed library, or None when they can't be aligned 1:1 (different slide counts).
    """
    if not original_slides or len(original_slides) != len(translation_slides):
        return None
    pairs = [
        (orig.strip(), trans.strip())
        for orig, trans in zip(original_slides, translation_slides)
        if orig.strip() and trans.strip()
    ]
    return pairs or None
