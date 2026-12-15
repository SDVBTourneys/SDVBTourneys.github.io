# Supabase setup for the Tournament Hub

Nothing secret belongs in this folder: the repo is public.

## 1. Apply the schema
Commit this `supabase/` folder to the repo root and push to `main`. The Supabase
GitHub integration applies everything in `migrations/` to your project. Check
Dashboard > Database > Migrations to confirm.

## 2. Create your admin login
1. Dashboard > Authentication > Users > Add user. Use your email and a strong,
   unique password, with "Auto Confirm User" on.
2. Authentication settings: turn OFF "Allow new users to sign up".
3. SQL editor, run once (use your email):

       insert into public.admins (user_id)
       select id from auth.users where email = 'YOUR_EMAIL_HERE';

## 3. Load the placeholder teams (testing only)
Run `test-data/placeholder-teams.sql` in the SQL editor.

## 4. Set the event code
The shared code players type to enter scores. At least 6 characters, stored
hashed, case-insensitive. Run once in the SQL editor with your own code (do not
commit it anywhere):

       insert into public.tournament_secrets (tournament_id, event_code_hash)
       select id, extensions.crypt(upper(trim('YOUR-CODE-HERE')), extensions.gen_salt('bf'))
         from public.tournaments where is_current
       on conflict (tournament_id) do update set event_code_hash = excluded.event_code_hash;

Once the admin page exists, it can change the code through `set_event_code()`.

## Keys
Only the project URL and the publishable (anon) key go in the website's code.
The database password and the service_role key never go in the repo.
