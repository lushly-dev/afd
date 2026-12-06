# Phase 7 design measurement M3 (D189): classify every tag of the given custom-elements manifests by what crossing a
# message boundary would need: A, attributes, slots and events only; B, also public non-attribute fields of JSON shape;
# C, also public methods; D, a public field typed as a function, element or other non-serialisable value.
# Usage: python3 m3-kit-coverage.py <custom-elements.json>... ; writes coverage.json in the working directory.
import json, re, sys
paths = sys.argv[1:]
LIFECYCLE = re.compile(r'^(connectedCallback|disconnectedCallback|attributeChangedCallback|adoptedCallback|formResetCallback|formDisabledCallback|formStateRestoreCallback|formAssociatedCallback|handle[A-Z].*|on[A-Z].*|.*Changed|render|template|styles|constructor)$')
NONSER = re.compile(r'=>|\bDate\b|\b(HTMLElement|HTMLSlotElement|Element|Node|File|Function|ElementDefinition|Template|ViewTemplate|ShadowRoot|Document|Window|EventTarget|AbortSignal|Promise|Map|Set|CSS|ElementStyles|Observable|Controller|Callback|Renderer)\b')
rows = []
for p in paths:
    d = json.load(open(p))
    for m in d['modules']:
        for x in m.get('declarations', []):
            tag = x.get('tagName')
            if not tag: continue
            attrs = {a['name'] for a in x.get('attributes', [])}
            attr_fields = {a.get('fieldName') for a in x.get('attributes', [])}
            fields, methods, nonser = [], [], []
            for mem in x.get('members', []):
                n = mem.get('name', '')
                if not n or n.startswith('#') or n.startswith('_') or mem.get('privacy') in ('private', 'protected') or mem.get('static'): continue
                if mem.get('inheritedFrom', {}).get('package', '').startswith('@lushly-dev/fast-element'): continue
                t = mem.get('type', {}).get('text', '')
                if mem['kind'] == 'method':
                    if LIFECYCLE.match(n): continue
                    methods.append(n)
                elif mem['kind'] == 'field':
                    if n in attr_fields or mem.get('readonly'): continue
                    if NONSER.search(t): nonser.append(f'{n}: {t}')
                    else: fields.append(f'{n}: {t}')
            events = [e.get('name') for e in x.get('events', []) if e.get('name')]
            slots = [s.get('name') or '(default)' for s in x.get('slots', [])]
            cls = 'D' if nonser else 'C' if methods else 'B' if fields else 'A'
            rows.append(dict(tag=tag, cls=cls, attrs=len(attrs), events=events, slots=slots, fields=fields, methods=methods, nonser=nonser))
json.dump(rows, open('coverage.json', 'w'), indent=1)
from collections import Counter
print(Counter(r['cls'] for r in rows), len(rows))
for r in sorted(rows, key=lambda r: (r['cls'], r['tag'])):
    print(r['cls'], r['tag'], 'attrs', r['attrs'], 'ev', ','.join(r['events'])[:60], '| F', '; '.join(r['fields'])[:120], '| M', ','.join(r['methods'])[:80], '| X', '; '.join(r['nonser'])[:140])
