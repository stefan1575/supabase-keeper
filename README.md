# Supabase keeper

Free Supabase projects pause after about a week without enough database requests. Once a day this
restores every paused project in Stefan's account and sends each active one a GraphQL request
through its Data API, as an app would. New projects are found through the Management API, with
nothing to configure.

- **Where:** GitHub Actions in this public repo (free minutes), daily at 03:17 UTC. GitHub turns
  off a public repo's schedule after 60 days without activity, so a run pushes an empty commit
  whenever the last commit is 30 days old.
- **Token:** a Supabase personal access token in the Actions secret `SUPABASE_ACCESS_TOKEN`:
  `gh secret set SUPABASE_ACCESS_TOKEN -R stefan1575/supabase-keeper`.
- **When it fails:** the run fails and opens one issue, "Supabase keeper failed", assigned to
  Stefan, with why each failed project couldn't be kept. The next run that keeps every project
  closes it.

```sh
gh workflow run "Supabase keeper" -R stefan1575/supabase-keeper   # run now
node --test                                                       # tests, against a fake Management API
SUPABASE_ACCESS_TOKEN=sbp_... node keeper.mjs                     # a run from this PC
```
