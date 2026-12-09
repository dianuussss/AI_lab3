# REPORT — AI code-review бот в CI

## 1. Ссылки

| Что | URL |
|-----|-----|
| Репозиторий | https://github.com/dianuussss/AI_lab3 |
| Workflow | `.github/workflows/ai-review.yml` |
| Review script | `review.js` |
| Чеклист для модели | `.github/review-instructions.md` |
| Evaluation PR | https://github.com/dianuussss/AI_lab3/pull/2 |
| Ветка | `lab/eval-v2` |
| Ground truth | `ground-truth/planted-issues.md` |
| Raw JSON (строчный review) | `evidence/review-pr2-inline.json` |
| Предыдущий прогон | `evidence/review-pr2-lines.json` |
| Успешный run | https://github.com/dianuussss/AI_lab3/actions/runs/48323228461 |

## 2. Архитектура решения

1. Trigger: `pull_request` → `opened` / `synchronize`.
2. `actions/checkout@v4` с `fetch-depth: 0`.
3. **Three-dot diff** всего PR до **head-коммита** (`pull_request.head.sha`, не merge-коммит `github.sha`):
   ```bash
   git diff origin/${{ base }}...${{ github.event.pull_request.head.sha }} -- . \
     ':(exclude)*.lock' ':(exclude)dist/*' ':(exclude)generated/*' ...
   ```
4. `review.js` дополнительно отфильтровывает binary / `dist` / `generated` / `*.lock`.
5. Порог: **800 строк** или **40 файлов** → комментарий «PR is too large…, review skipped», модель не вызывается.
6. В prompt уходят только: `.github/review-instructions.md` + отфильтрованный diff (не весь репозиторий).
7. Модель: Google Gemini (ListModels + fallback по flash-моделям, retry на 503) → structured JSON `{ "comments": [{ file, line, severity, message, reason }] }`.
8. `review.js` при необходимости дополняет `line` по unified diff (`@@ +START`).
9. Публикация — **один** pull request review (`event: COMMENT`) с массивом строчных комментариев (`path`, `line`, `side: RIGHT`). Строка, которой нет в diff, в review не уходит, а попадает в итог `summary`. Локальная правка может быть блоком `suggestion`.
10. При timeout / HTTP error / битом JSON / ошибке GitHub API — fallback, **exit code 0** (CI не красный).

### Почему порог 800 / 40

Контекст модели ограничен; сырой unified diff раздут. 800 строк ≈ компактный feature-PR. Mega-рефакторинги лучше ревьюить человеком / чанками. Числа зафиксированы в `review.js` (`MAX_DIFF_LINES`, `MAX_CHANGED_FILES`).

### Безопасность

- `GEMINI_API_KEY` только в GitHub Secrets → env step.
- Permissions: `contents: read`, `pull-requests: write` (минимум для checkout + comment).
- В коде/логах ключ не печатается; в post-comment есть redaction `AIza…` / `sk-…`.

## 3. Evaluation: посаженные проблемы

8 эталонных дефектов (GT-1…GT-8) + 2 false-positive bait — см. `ground-truth/planted-issues.md`.

| Категория | ID |
|-----------|-----|
| security | GT-1, GT-3 |
| bug | GT-2 |
| missing test | GT-4, GT-5 |
| stylistic | GT-7, GT-8 |
| fetch without try/catch | GT-6 |
| false-positive bait | FP-BAIT-1 (`$1` SQL), FP-BAIT-2 (fetch уже в try/catch) |

## 4. Метрики (precision / recall / FP + line)

Актуальный прогон: один review со строчными комментариями на вкладке Files changed, [PR #2](https://github.com/dianuussss/AI_lab3/pull/2) (2026-12-09). JSON: `evidence/review-pr2-inline.json`.

```bash
node scripts/score-review.js evidence/review-pr2-inline.json
```

### Сопоставление с GT

| GT | Эталон line | line бота |
|----|-------------|-----------|
| GT-1 SQL injection | 11 | 11 |
| GT-2 null deref | 47 | 47 |
| GT-3 hardcoded secret | 8 | 8 |
| GT-4 `/search` без теста | 55 | 55 |
| GT-5 `/admin/stats` без теста | 64 | 64 |
| GT-6 bare fetch | 70 | 70 |
| GT-7 console.log | 58 | 58 |
| GT-8 `var` | 11 | 11 |

На `src/search.js:11` два отдельных комментария: SQL injection и `var`.

### Результаты

| Метрика | Значение |
|---------|----------|
| TP / FN / FP | **8 / 0 / 0** |
| **precision** | **1.00** |
| **recall** | **1.00** |
| **line recall** (точное совпадение, допуск ±3) | **1.00** (8/8) |

False-positive bait не сработали.

## 5. Качество ревьюера (краткий разбор)

- Публикация совпадает с лекцией: один review `COMMENT` и комментарии к строкам на Files changed, а не один общий комментарий к PR.
- Номера строк модель берёт из префиксов `L<n>` в diff; строка вне diff в inline-review не уходит.
- На этом прогоне все 8 эталонов попали в точную строку, включая оба замечания на `search.js:11`.
- Bait не сработали.

## 6. Чек-лист перед сдачей

- [x] Workflow на `opened` / `synchronize`
- [x] Ключ только в Secrets (не в коде)
- [x] Three-dot diff `base...head`
- [x] Игнор `*.lock`, `dist/`, `generated/`, binary
- [x] `review-instructions.md` существует и читается в `review.js`
- [x] Порог размера + skip
- [x] Structured JSON + fallback без падения
- [x] Комментарий в PR (workflow step)
- [x] Evaluation PR + комментарий бота: https://github.com/dianuussss/AI_lab3/pull/2
- [x] Метрики посчитаны (§4)
