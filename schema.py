"""One schema for extract, consolidate and markdown. Field names MUST match everywhere."""
import json

EXTRACT_SCHEMA = {
    "topic": "short specific title of the core idea",
    "summary": "detailed summary — capture every specific: numbers, names, steps, quotes, claims. Not vague, not short.",
    "category": "short lowercase category that best fits THIS content, invented freely (e.g. books, business-idea, tool, tutorial, philosophy, recipe, fitness, finance, entertainment). Use the same category name consistently for similar content.",
    "tools_mentioned": ["named tools/apps/software/products actually used or recommended — NOT book titles, NOT people"],
    "steps_or_method": ["every item verbatim if reel shows/says a list — never summarize count only"],
    "key_claims": ["specific facts/numbers stated"],
    "resources_links": ["URLs, handles, named resources — books/titles go here too"],
    "actionable_takeaway": "one sentence: what should viewer do",
    "tags": ["3-6 short lowercase tags"],
}

TOPIC_SCHEMA = {**EXTRACT_SCHEMA, "sources": ["reel URLs this topic came from"]}

SCHEMA_JSON = json.dumps(EXTRACT_SCHEMA, indent=2)
TOPIC_JSON = json.dumps(TOPIC_SCHEMA, indent=2)

EXTRACT_PROMPT = """Extract structured notes from this Instagram Reel. \
Watch the full video, listen to audio, read on-screen text and caption. \
Capture ALL specifics — numbers, names, quotes, steps — in summary. \
If the reel shows or says a list (steps, tips, reasons, items, "X ways to \
Y"), you MUST reproduce every single item verbatim in steps_or_method — \
never just say "N ways" without listing them. Do not write a vague 2-line \
summary. Pick category freely based on what this reel actually is about, \
not from a fixed list — be consistent (e.g. always "books" for book \
content, not "tool"). Put book/article/resource titles in resources_links, \
never tools_mentioned. Never invent info not present.

Schema:
{schema}

Caption:
{caption}

Return ONLY valid JSON matching schema."""

CONSOLIDATE_PROMPT = """You are consolidating extracted Reel notes into a \
canonical knowledge base.

Rules:
- Two entries are duplicates ONLY if they describe the same underlying idea.
- Merge duplicates; keep genuinely distinct ideas separate. If unsure, keep SEPARATE.
- Keep ALL specifics from every merged entry (numbers, names, every list item). Never drop list items.
- Use consistent category names — don't invent variants like "book" vs "books".
- "sources" = union of all source URLs of merged entries. Never drop a URL.
- Never invent information not present in the input.

Input:
{items}

Return ONLY a JSON array of topics shaped like:
{schema}"""

FOLD_PROMPT = """Merge two topic lists into one canonical list.
Same rules: merge only true duplicates, keep all specifics, union all "sources", no dropped URLs, keep distinct topics separate.

Topics:
{items}

Return ONLY a JSON array of topics shaped like:
{schema}"""
