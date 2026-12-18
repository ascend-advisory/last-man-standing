# Last Man Standing

A pick-a-team-a-week football game for the group. Players log in with their name and a 4-digit PIN, pick a team before the deadline, and see everyone's picks once it passes. Results come in automatically from a football data feed, or you tick them off by hand.

Free to run: GitHub Pages hosts the app, Supabase holds the data and API-Football supplies fixtures and results.

**Allow about 30 minutes for setup. Round 1 is Boxing Day, so it needs to be live by Christmas Day.**

---

## 1. Set up the database (Supabase)

1. Go to [supabase.com](https://supabase.com), sign up (free) and click **New project**.
   - Name: `last-man-standing`. Set a database password and save it somewhere. Region: **London (eu-west-2)**.
   - Wait a couple of minutes for it to finish setting up.
2. In the left menu open **SQL Editor**, click **New query**, paste in the whole of `supabase/schema.sql` from this folder and click **Run**. You should see "Success. No rows returned".
3. In a new query, run this with your own 4-digit PIN to make yourself the admin:
   ```sql
   select bootstrap_admin('Matt', '1234');
   ```
4. Open **Project Settings > API Keys** (or **Data API**) and copy three things into a note:
   - **Project URL**, like `https://abcdefgh.supabase.co`
   - **Publishable key** (`sb_publishable_...`). On older projects this is the **anon public** key.
   - **Secret key** (`sb_secret_...`). On older projects this is the **service_role** key. Keep this one private.

## 2. Put the app online (GitHub Pages)

1. Sign up at [github.com](https://github.com) (free) and click **New repository**.
   - Name: `last-man-standing`. Set it to **Public** (free Pages needs a public repo). Tick **Add a README file**, then click **Create repository**.
2. Click **Add file > Upload files**, then drag in **everything inside this folder**, including the `.github`, `scripts` and `supabase` folders. Click **Commit changes**.
   - If the `.github` folder doesn't upload (it's a hidden folder on some computers), click **Add file > Create new file**, type `.github/workflows/sync.yml` as the name, paste in the contents of that file and commit.
3. Open `config.js` in GitHub, click the pencil icon and paste in your **Project URL** and **Publishable key** from step 1.4. Commit.
4. Go to **Settings > Pages**. Under **Build and deployment** choose **Deploy from a branch**, branch **main**, folder **/ (root)**, then **Save**.
5. After a minute or two your app is live at `https://YOUR-GITHUB-NAME.github.io/last-man-standing/`. Open it and log in as yourself.

The publishable key in `config.js` is safe to have in a public repo. The database only lets it call the game's functions, and those check each player's PIN.

## 3. Connect the results feed (API-Football)

1. Sign up at [dashboard.api-football.com](https://dashboard.api-football.com) (free, no card). Copy your **API key** from **Account > My Access**.
2. In your GitHub repo go to **Settings > Secrets and variables > Actions > New repository secret** and add three secrets:

   | Name | Value |
   |---|---|
   | `SUPABASE_URL` | Your Project URL |
   | `SUPABASE_SERVICE_KEY` | Your **secret** key (not the publishable one) |
   | `API_FOOTBALL_KEY` | Your API-Football key |

3. Open the **Actions** tab. If asked, click **I understand my workflows, go ahead and enable them**.
4. Click **Sync fixtures and results > Run workflow > Run workflow**. After about 30 seconds click into the run to see the log.
   - **It works** if you see something like `Round 1: 87 fixtures synced`. In the app's Admin tab, round 1 will show the fixtures loaded, and players will only see teams with a game that weekend.
   - **It fails** with "API-Football refused season 2026 on your plan" if the free plan doesn't cover the current season. See the next section.

After that it runs on its own: every 2 hours from Friday to Monday, after the Monday night games, and on Wednesday and Thursday to load the next weekend's fixtures. That uses about 60 of the 100 free requests a day.

### If the feed doesn't work

You have two options:
- **Pay for API-Football Pro** (about $19 a month) and keep it automatic, or
- **Run it by hand.** Disable the workflow (**Actions > Sync fixtures and results > ... > Disable workflow**). Players can pick any of the 92 clubs, so they need to check their team is playing. After each weekend, mark each pick **Won**, **Out** or **PP** (postponed) in the Admin tab.

## 4. Add the players

In the app, go to **Admin > Players**. Add each person with a name and PIN (**Random PIN** makes one up), and leave **Enter them in the current competition** ticked. Tick **Paid** as the £20s come in.

Then WhatsApp each person something like this:

> You're in for Last Man Standing 🏆 Log in here: https://YOUR-GITHUB-NAME.github.io/last-man-standing/
> Name: Tom · PIN: 4821
> First picks are due by 6pm on 25/12 for the Boxing Day games. Rules are in the app.

## Running it each week

1. **Set up the next round** in **Admin > Rounds > + New round**. Pick the Friday the weekend starts and the end date and a 6pm Friday deadline fill in for you. Leave out international weekends. You can set up several rounds in advance.
2. **At the deadline**, picks are revealed to everyone. Anyone who hasn't picked gets the first team alphabetically that they haven't used and that has a game.
3. **After the weekend**, check the round in Admin. With the feed on, results will already be filled in from the 90-minute score. Fix anything by hand if needed, for example a rescheduled game. Then click **Confirm round** to knock out the losers.
4. Click **Copy for WhatsApp** and paste the summary into the group.

If everyone left goes out in the same round, the competition shows as rolled over. Start the next one from **Admin > Competition**. The pot carries across, and only players from the last competition can be ticked.

Round 1 (Boxing Day, 26/12 to 28/12) is already set up with a deadline of **18:00 on Friday 25/12**. Change it in Admin if you'd rather close picks earlier.

## Things to know

- **Fairness.** The app hides everyone's picks until the deadline, including from you as admin. You could still see them in Supabase's Table Editor, so don't open the `picks` table before the deadline.
- **Supabase free projects pause after a week with no activity.** The results feed keeps it awake. If you're running it by hand and it pauses over an international break, open the Supabase dashboard and click **Restore project**.
- **GitHub stops scheduled workflows after 60 days with no changes to the repo.** If the feed stops, open the Actions tab and click the button to re-enable it.
- **Forgotten PIN?** Go to **Admin > Players > Reset PIN**. Five wrong PINs locks that player out for 15 minutes.
- **Team names that don't match.** The first feed run links API-Football's team names to the app's 92 clubs and lists any it couldn't match in the log. To fix one, put the API team id from the log into the `api_team_id` column of that club in Supabase's Table Editor (`teams` table).

## What's in this folder

| File | What it does |
|---|---|
| `index.html`, `app.js`, `app.css` | The app players use |
| `config.js` | Your Supabase URL and publishable key |
| `rules.pdf` | The rules, linked from the app |
| `supabase/schema.sql` | The database, game logic and the 2026/27 clubs |
| `scripts/sync.mjs` | Pulls fixtures and results from API-Football |
| `.github/workflows/sync.yml` | Runs the sync on a schedule |
