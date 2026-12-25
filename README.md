# Last Man Standing

A pick-a-team-a-week football game for the group. Players log in with their name and a 4-digit PIN, pick a team before the deadline, and see everyone's picks once it passes. Results come in automatically from LiveScore's scores feed, and you confirm each round.

Free to run: GitHub Pages hosts the app, Supabase holds the data and LiveScore's public feed supplies fixtures and results.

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

## 3. Results feed (LiveScore)

Fixtures and results come from the public scores feed behind livescore.com. It's free and needs no key. It covers the Premier League, Championship, League One, League Two and the FA Cup, and it gives the 90-minute score separately, so extra time and penalties never count.

The only secret needed is in **Settings > Secrets and variables > Actions**:

| Name | Value |
|---|---|
| `SUPABASE_SERVICE_KEY` | Your Supabase **secret** key (`sb_secret_...`) |

It runs on its own, following the actual kick-off times:

- **Results:** every 15 minutes from Friday to Monday, it checks for any game that kicked off more than 110 minutes ago and still has no final result. If there's none, it stops straight away. If there is one, it fetches that day's scores and keeps checking every 15 minutes until the result is in (extra time included). Results usually appear within about 30 minutes of the final whistle.
- **Fixtures:** a full refresh on Wednesday, Thursday and Friday mornings loads the coming weekend's games, and a Tuesday morning sweep catches anything moved.

**To check it by hand:** open **Actions > Sync fixtures and results > Run workflow**.
- Leave the dates blank for a normal sync.
- Put in past dates (for example `2026-12-12` and `2026-12-14`) to see what it reads for that weekend and how each pick would have been scored. Nothing is saved.

### If the feed stops working

LiveScore's feed isn't an official, documented service, so they could change it without warning. If that happens, the sync log says so plainly and nothing is changed. Enter results by hand in the Admin tab (**Won**, **Out** or **PP**) until it's fixed. Players can still pick and the game carries on as normal.

## 4. Get people signed up

**Let them sign themselves up (easiest).** In **Admin > Competition > Sign-ups**, set a join code (for example `LIGHTY26`) and click **Save**. Then click **Copy invite for WhatsApp** and paste it into the group. The invite link has the code built in, so people only choose a name and a 4-digit PIN. They're entered straight away and taken to a **Pay to play** screen. The **Pay £20 with Monzo** button opens your Monzo.me link with £20 and "LMS <their name>" filled in, so you can match payments. Once they've paid they tap **I've paid**, which unlocks the app and shows them as **Says paid** in Admin. Check the money has arrived in Monzo, then tick **Paid**. Unticking **Paid** locks them out again. Anyone who hasn't paid or tapped **I've paid** by the round 1 deadline is dropped automatically and gets no auto-pick. You're never asked to pay as admin. Change the payment link under **Admin > Competition > Sign-ups**.

Sign-ups close automatically at the first pick deadline. They stay closed for a rollover competition, which is only for the previous players. Click **Turn off** to close them sooner.

**Or add people yourself** in **Admin > Players**, with a name and PIN (**Random PIN** makes one up), and send them the link and PIN.

Players can change their own PIN with the **PIN** button at the top of the app. If someone forgets theirs, use **Reset PIN** in Admin.

## Running it each week

It runs itself:

1. **At the deadline**, picks are revealed to everyone. Anyone who hasn't picked gets the first team alphabetically that they haven't used and that has a game.
2. **During the weekend**, results come in from LiveScore within about 30 minutes of each final whistle, based on the 90-minute score.
3. **When every remaining pick has a result**, the round confirms itself. Losers are knocked out, and a winner or a rollover is declared.
4. **The next round is set up straight away** for the next Friday-to-Monday weekend with Premier League, Championship or FA Cup games, so international weekends are skipped. Picks close at 6pm Friday, or one hour before the first kick-off if a game starts earlier (a bank holiday Friday, say). Its fixtures load at the same time.

What's left for you:
- Post the invite before the first round, tick **Paid** as the money comes in, and add or remove players.
- Use **Copy for WhatsApp** on the board to post each round's results to the group.
- Step in if needed: change a result or a pick in **Admin > Rounds**, **Reopen round** to undo a confirmation, or **Edit** a round's dates and deadline.

If everyone left goes out in the same round, the competition shows as rolled over and no new round is created. Start the next one from **Admin > Competition**. The pot carries across, and only players from the last competition can be ticked. Anyone who went out in the final week is marked **(free entry)**: they skip the pay screen and don't add to the pot, since their £20 is already in the carried pot. Everyone else pays as normal. Once it's started, its first round is set up automatically.

Round 1 (Boxing Day, 26/12 to 28/12) is already set up with a deadline of **18:00 on Friday 25/12**.

## Things to know

- **Fairness.** The app hides everyone's picks until the deadline, including from you as admin. You could still see them in Supabase's Table Editor, so don't open the `picks` table before the deadline.
- **Supabase free projects pause after a week with no activity.** The results feed keeps it awake. If you're running it by hand and it pauses over an international break, open the Supabase dashboard and click **Restore project**.
- **GitHub stops scheduled workflows after 60 days with no changes to the repo.** If the feed stops, open the Actions tab and click the button to re-enable it.
- **Forgotten PIN?** Go to **Admin > Players > Reset PIN**. Five wrong PINs locks that player out for 15 minutes.
- **Team names that don't match.** The first feed run links LiveScore's team names to the app's 92 clubs and lists any it couldn't match in the log. To fix one, put the team id from the log into the `api_team_id` column of that club in Supabase's Table Editor (`teams` table).

## What's in this folder

| File | What it does |
|---|---|
| `index.html`, `app.js`, `app.css` | The app players use |
| `config.js` | Your Supabase URL and publishable key |
| `rules.pdf` | The rules, linked from the app |
| `supabase/schema.sql` | The database, game logic and the 2026/27 clubs |
| `scripts/sync.mjs` | Pulls fixtures and results from LiveScore |
| `.github/workflows/sync.yml` | Runs the sync on a schedule |

## Match details on the board

Tap any revealed pick on **The board** to see the opponent, home or away, both sides' league position and their last five league results. The sync reads each division's table from LiveScore and saves the position and form on each fixture until kick-off, then freezes it, so older rounds show how teams stood going into that game. If a table can't be read, the sync carries on and the card shows what it has.
