<!-- SPDX-License-Identifier: CC-BY-4.0 -->
# L0189 RAG Training Examples

Example requests, in the voice of a coding agent that has already read the code. Each one gives the facts explicitly: the repository, revision and time; the modules with their ids and names; the functions with id, name, path and line; and the calls. The generator copies them exactly. Every request here is in scope.

## Category 1: Overviews (1–3)

1. Snapshot of acme/shop at revision 4f1c2e9, read 2026-12-29T10:00:00Z, scope "Main parts". Modules: web "Web front end" (role "Pages and forms"); api "Order API" (role "HTTP routes"); db "Persistence" (role "Postgres access"). Functions: web/render-cart "renderCart" at web/src/cart.tsx:14; api/post-order "postOrder" at api/src/orders.ts:30; db/insert-order "insertOrder" at db/src/orders.sql.ts:8. Calls: render-cart → post-order, post-order → insert-order. Keep every module closed.
2. Snapshot of graffiticode/graffiticode at revision cd1941eb, read 2026-12-29T10:00:00Z, scope "Backend map". Modules: api "API gateway"; auth "Auth service"; lang "Language dispatch". Functions: api/post-task "postTask" at packages/api/src/routes/task.js:20; auth/verify "verifyToken" at packages/auth/src/verify.js:11; lang/base-url "getBaseUrl" at packages/api/src/lang/base-url.js:12. Calls: post-task → verify, post-task → base-url.
3. Snapshot of acme/etl at revision 9a0b1c2, read 2026-12-28T16:45:00+01:00. Modules: extract "Extract"; transform "Transform"; load "Load". Functions: extract/read-csv "readCsv" at src/extract/csv.py:5; transform/clean "clean" at src/transform/clean.py:22; load/write-table "writeTable" at src/load/table.py:40. Calls: read-csv → clean, clean → write-table. Show every function.

## Category 2: Paths through the code (4–6)

4. How a submitted task reaches the interpreter. Repo graffiticode/graffiticode, revision cd1941eb, time 2026-12-29T10:00:00Z. Modules: api "Task API"; lang "Language dispatch"; storage "Task storage". Functions: api/get-data "getData" at packages/api/src/routes/data.js:31; lang/base-url "getBaseUrlForLanguage" at packages/api/src/lang/base-url.js:12; lang/compile "compile" at packages/api/src/lang/compile.js:40; storage/save-state "saveState" at packages/api/src/storage.js:48. Calls: get-data → base-url, get-data → compile, compile → save-state (inferred). Open lang.
5. The checkout path in acme/shop at revision 4f1c2e9, read 2026-12-29T10:00:00Z. Module checkout "Checkout" holds a nested module payment "Payments" with function charge "charge" at api/src/payment/charge.ts:18, and function submit "submitCheckout" at api/src/checkout.ts:7. Module ledger "Ledger" has function record "recordCharge" at api/src/ledger.ts:55. Calls: submit → charge, charge → record. Open checkout and payment.
6. Where task state is saved and who reads it. Repo graffiticode/graffiticode, revision cd1941eb, time 2026-12-29T10:00:00Z, scope "Task state". Modules: api "Task API" with post-task "postTask" at packages/api/src/routes/task.js:20 and get-task "getTask" at packages/api/src/routes/task.js:64; storage "Task storage" with save-state "saveState" at packages/api/src/storage.js:48 and load-state "loadState" at packages/api/src/storage.js:80. Calls: post-task → save-state, get-task → load-state. Open storage.

## Category 3: Updates after a change (7–8)

7. Update: saveState moved from module storage into a new module store "Workflow store", now at packages/api/src/workflow-store.js:9. New revision 5e0a7b1, time 2026-12-29T11:30:00Z. Keep its id save-state and every call. Open store.
8. Update: the snapshot now also covers module auth "Auth service" with function verify "verifyToken" at packages/auth/src/verify.js:11, called by post-task. Same revision and time. Keep everything else as it is.
