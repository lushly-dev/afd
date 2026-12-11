# Cached site web fonts

Latin `.woff2` subsets for the four Google Fonts families that `site/` loads, served locally by
`scripts/check-site-width.mjs` so the site width check measures real typography with zero network
access (including in offline Loam OS machines, #4900).

All four families are licensed under the SIL Open Font License 1.1:

| Family | File | Weights | Upstream Google Fonts URL | SHA-256 |
| --- | --- | --- | --- | --- |
| Archivo Black | `archivo-black-400.woff2` | 400 | `https://fonts.gstatic.com/s/archivoblack/v23/HTxqL289NzCGg4MzN6KJ7eW6CYyF_g.woff2` | `25f33e61cf995abd6be62931cf03bf427286259177b43618cc410ee0157cfd30` |
| IBM Plex Mono | `ibm-plex-mono-400.woff2` | 400 | `https://fonts.gstatic.com/s/ibmplexmono/v23/-F63fjptAgt5VM-kVkqdyU8n1i8q1w.woff2` | `7ced53420784c93cecccb7c27237594f0e41e5a7990581565f0aef8eda9e9d2f` |
| IBM Plex Mono | `ibm-plex-mono-500.woff2` | 500 | `https://fonts.gstatic.com/s/ibmplexmono/v23/-F6qfjptAgt5VM-kVkqdyU8n3twJwlBFgg.woff2` | `6e618344335cc436ffd25deba4f4cb5a60ca6c3a4832e67f236ca43922f74eea` |
| IBM Plex Mono | `ibm-plex-mono-600.woff2` | 600 | `https://fonts.gstatic.com/s/ibmplexmono/v23/-F6qfjptAgt5VM-kVkqdyU8n3vAOwlBFgg.woff2` | `cecb8f0bc58b996a828bc0a23e2814e4acec33f0f531adf565c0248e242061e1` |
| Inter | `inter-var.woff2` | 400, 500, 600 | `https://fonts.gstatic.com/s/inter/v21/UcC73FwrK3iLTeHuS_nVMrMxCp50SjIa1ZL7.woff2` | `7607354f1c7c3affaa83d5efbc70b35528d5f4a9d2976f5537c21a5ffc9caa90` |
| Space Grotesk | `space-grotesk-var.woff2` | 300, 400, 500, 600, 700 | `https://fonts.gstatic.com/s/spacegrotesk/v22/V8mDoQDjQSkFtoMM3T6r8E7mPbF4Cw.woff2` | `0640890476fc1198ab4de571fb658de443c4d85b66466ec09534a8737ab1ce9d` |

When a public page under `site/` adds a new Google Fonts family or weight, `check-site-width.mjs`
refuses the uncached request until the `.woff2` file and its entry in `manifest.json` are added
here.
