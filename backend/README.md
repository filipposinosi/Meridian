# Meridian backend

FastAPI app (`app/`): routes in `app/routes/`, pipeline modules in `app/modules/`, shared logic in `app/services/`, run queue and subject paths in `app/core.py`.

```bash
pip install -e ".[dev]"
MERIDIAN_DEV=1 uvicorn app.main:app --reload   # http://localhost:8000
pytest
ruff check app tests
```

The frontend proxies `/api` to this server in dev. Normally start everything with `npm run dev:desktop` in `frontend/`. See `../AGENTS.md` and `../docs/development.md`.
