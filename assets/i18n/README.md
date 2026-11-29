# Site translations

The homepage and generated news pages load their interface text from these files. `en.json` is the
source and fallback: any key missing from another language shows in English. The language menu saves
the visitor's choice across pages. Without a saved choice, Chinese browser preferences (`zh`, `zh-CN`,
`zh-Hans`, and other `zh-*` tags) select Simplified Chinese (`zh-CN`).

- **Add a language:** copy `pt-BR.json`, translate the values (never the keys), save it as `<code>.json`
  (a BCP 47 code such as `fr` or `de`), then add it to `LANGS` and to `pickLang()` in `assets/js/i18n.js`.
- **Placeholders** such as `{n}`, `{ago}` or `{name}` are filled in by the page. Keep them as they are.
- **`_one` / `_other`** keys are the singular and plural forms of a count.
- **`ms.*`, `gw.*`, `stab.*` and the scoring labels under `track.*`** translate the scoring scale.
  Their English lives in `assets/js/scoring.js`, so `en.json` doesn't repeat them.
- **Text only:** translations are inserted as plain text, so HTML in a value shows up literally.
- **Editorial content:** project summaries, pinned messages and news headlines and article bodies use
  the original text from the data files. The news archive and article pages translate navigation,
  dates and other interface labels.

Contributions are welcome through a pull request.
