# หารหรรษา | GitLab Starter 🐸

Mobile-first receipt bill splitting. Demo mode works without keys. Michelin OCR is called from Flask backend. Databricks persistence is a **first-stage draft bill write only**; item/member/share persistence and bill-sharing URLs are **not yet implemented**.

## Local start
1. Install Python 3.12.
2. `python -m pip install -r requirements.txt`
3. Copy `.env.example` to `.env` and configure secrets privately. Never upload `.env` to GitLab.
4. `python app.py`
5. Open `http://127.0.0.1:5000` and click demo mode.

## GitLab first step
1. GitLab > New project > Create blank project.
2. Name: `hanhansa-bill-split`; Visibility: **Private** (internal deployment does not require user login).
3. Create project, then upload the ZIP contents as repository files (not the ZIP alone), or use Git push.
4. CI pipeline only validates code. **No deployment target is configured** until Michelin-approved hosting is identified.

## Databricks
- Warehouse host and path are in `.env.example`; the OAuth client ID/secret must be configured server-side after IT approval.
- The SQL INSERT uses positional parameters and writes one row to `prd_self_service.user_e140547.bills`.
- Database schema and writes need an integration test with your actual credentials. No real Databricks connection was tested.
- Never send the secret to a browser, source control, or chat.

## Before production
Implement member/item/share persistence, data ownership/access checks for public share links, database write retries/idempotency, bill validation, rate limiting and HTTPS. Databricks SQL Warehouse is compute, **not** the Flask web host. GitLab CI/CD requires a separate approved hosting target.
