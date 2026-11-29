#!/usr/bin/env python3
"""Compare a saved GitHub Copilot pricing page with a dated rate version.

Usage: python3 scripts/check-copilot-pricing.py /path/to/pricing.html
The image table needs a separate usage schema and is reported, not compared.
"""
import json
import re
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path


class Tables(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables, self.rows, self.row, self.text = [], None, None, None
        self.suppressed = 0

    def handle_starttag(self, tag, attrs):
        if tag == 'table':
            self.rows = []
        elif self.rows is not None and tag == 'tr':
            self.row = []
        elif self.row is not None and tag in ('td', 'th'):
            self.text = []
        elif self.text is not None and tag == 'sup':
            self.suppressed += 1

    def handle_data(self, data):
        if self.text is not None and not self.suppressed:
            self.text.append(data)

    def handle_endtag(self, tag):
        if tag == 'sup' and self.suppressed:
            self.suppressed -= 1
        elif tag in ('td', 'th') and self.text is not None:
            self.row.append(' '.join(''.join(self.text).split()))
            self.text = None
        elif tag == 'tr' and self.row is not None:
            if self.row:
                self.rows.append(self.row)
            self.row = None
        elif tag == 'table' and self.rows is not None:
            self.tables.append(self.rows)
            self.rows = None


def model_id(label):
    if label == 'Claude Opus 4.8 (fast mode) (preview)':
        return 'claude-opus-4.8-fast'
    return re.sub(r'\s+', '-', label.lower())


def price(value):
    return 0.0 if value == 'Not applicable' else float(value.removeprefix('$').replace(',', ''))


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    page = Path(sys.argv[1]).read_text(encoding='utf-8')
    parser = Tables()
    parser.feed(page)
    rows = {}
    for table in parser.tables:
        if not table:
            continue
        header = table[0]
        if 'Model' not in header or 'Input' not in header or 'Output' not in header or 'Cached input' not in header:
            continue
        for row in table[1:]:
            if len(row) != len(header):
                raise ValueError(f'malformed row: {row}')
            values = dict(zip(header, row))
            label = values['Model']
            name = model_id(label)
            tier = 'long-context' if values.get('Tier') == 'Long context' else 'default'
            threshold = values.get('Threshold (input tokens)', 'Not applicable')
            above = int(re.search(r'([\d,]+)K', threshold).group(1).replace(',', '')) * 1000 if tier == 'long-context' else 0
            key = (name, tier)
            if key in rows:
                raise ValueError(f'duplicate row: {key}')
            rows[key] = (above, price(values['Input']), price(values['Cached input']),
                         price(values.get('Cache write', 'Not applicable')), price(values['Output']))
    if not rows:
        raise ValueError('no text-model pricing rows in page')
    root = Path(__file__).resolve().parent.parent
    code = '''import { COPILOT_RATE_VERSIONS as versions } from "./packages/host/src/usage/rates.ts";
const v = versions.find(x => x.id === "copilot-public-2026-11-18");
if (!v) throw new Error("missing November rate version");
console.log(JSON.stringify(v.models));'''
    models = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', code], cwd=root, text=True))
    rates = {(m['id'], t['name']): (t['abovePromptTokens'], *[t['usdPerMillion'][k] for k in ('input', 'cacheRead', 'cacheWrite', 'output')])
             for m in models for t in m['tiers']}
    errors = []
    for key, wanted in sorted(rows.items()):
        actual = rates.get(key)
        if actual != wanted:
            errors.append(f'{key}: page={wanted} table={actual}')
    for error in errors:
        print(error)
    print(f'Compared {len(rows)} public text-model tiers; {len(errors)} mismatches.')
    retained = sorted(set(rates) - set(rows))
    print(f'Historical tiers retained but absent from page: {len(retained)}')
    for name, tier in retained:
        print(f'  {name} {tier}')
    image = [row[0] for table in parser.tables if table and 'Image input' in table[0] for row in table[1:]]
    if image:
        print('Image models require separate token buckets: ' + ', '.join(image))
    return bool(errors)


if __name__ == '__main__':
    sys.exit(main())
