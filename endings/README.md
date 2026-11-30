# Ending sets

One title per line.  Blank lines and lines starting with `#` are ignored.
Redirects are resolved to their target article; titles that do not exist in the
dump are skipped with a warning.

| File | Titles | Source | Notes |
|---|---:|---|---|
| `vital3.txt` | 1,004 | [Wikipedia:Vital articles/Level/3](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/3) | ~1,000 core articles; one title ("Geographical regions") is unresolved in the 2026-11-01 snapshot |
| `vital4.txt` | 10,027 | [Wikipedia:Vital articles/Level/4](https://en.wikipedia.org/wiki/Wikipedia:Vital_articles/Level/4) | ~10,000 articles, the set used by several speedrun sites |
| `demo10.txt` | 10 | hand-written | smoke test / benchmark |

Both vital-article lists were fetched with `scripts/fetch_endings.py` on
2026-11-29.  Regenerate them with:

```sh
python3 scripts/fetch_endings.py --level 3 --out endings/vital3.txt
python3 scripts/fetch_endings.py --level 4 --out endings/vital4.txt
```

To add your own ending set, create a text file and run:

```sh
./wtb gen --graph graph --endings my_endings.txt --out endings --threads 8 --date 20261101
```

Existing tables are skipped, so mixing sets in the same `endings/` directory is
safe and resumable.
