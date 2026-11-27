Backend code runs on Supabase as Edge Functions:
- `ai`: checks login, daily limits and site settings, then calls the AI model.
- `signup`: creates accounts that are already confirmed (no email link).
- `admin`: powers admin.html; every request is checked against the hashed admin password.

Secrets (the OpenRouter key and the admin password hash) live in the Supabase vault, never in this repo.
