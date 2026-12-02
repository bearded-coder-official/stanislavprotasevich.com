# Portfolio

One page that shows the work, addressed to whoever the URL names.

- `/` is the page for anyone: his photo, a greeting ("Hi, I’m" / STANISLAV / "Software engineer in Vancouver") and the contact form with LinkedIn and the CV. Nothing else: no works, no bar, no footer.
- `/for/<slug>` is the page for one employer: the whole show, with its own greeting, its own table of what they ask for and what I have, its own letter. These pages are never indexed (below) and are not linked from anywhere.
- Languages: English, the default, has the addresses without a prefix; any other language has its code in front (`/ru/`, `/ru/for/<slug>`), and `/en/...` moves to the address without it (301). See "Languages".

The employer page is a keynote of one-screen slides in one dark palette: the cover, "Six things" (the index), a stage for each work (title, chapters, then "How it is built"), the fit, short answers, the letter and the contact form. `production/SITE.md` is the design, `production/COPY.md` the wording.

It is a single Go binary with no dependencies outside the standard library. The front end is hand-written CSS and JavaScript modules: no framework, no build step.

## Run it

```sh
make dev      # http://localhost:8080, files re-read on every request, missing clips shown as slates
make test     # Go tests
make qa       # the interaction suite in headless Chrome (see "Testing" below)
make check    # validate the content, list media that is still missing
make visits   # who opened which page and how far they got
./bin/site -messages   # what came through the contact form
```

`make dev` runs with `-dev -draft`. In draft mode a work whose film is not delivered whole shows a plain slate for each missing clip, and `/_shots` lists every file with its state. Without `-draft` a work is on the page only when its film is delivered whole (the film, `chapters.json`, the title clip and every chapter clip): a film is one take, and a missing piece would break it. Nothing else is ever shown in its place.

## Where things live

| Path | What it holds |
| --- | --- |
| `content/en/site.json` | What is true for every reader, in English: the person, the cover text, the index, the works with their chapters, facts and limits, the short answers, the contact text, `seo`. |
| `content/en/profiles/<slug>.json` | What is written for one reader: greeting, buttons, the fit, the letter, the contact line. `default.json` is the page at `/`. Only `default.json` and `example.json` are in git: the real company pages are local (`.gitignore`). |
| `content/<lang>/` | Another language: the same two, translated. |
| `content/files/cv.pdf` | Served at `/cv.pdf`, for every language. |
| `media/` | Finished films only, as delivered by production (see "A work"). Not in git. |
| `media-qa/` | Synthetic films for the test suite, made by `make qa-media`. Not in git. |
| `web/templates`, `web/static` | The page, its styles and scripts. Embedded in the binary. |
| `data/` | `visits.jsonl`, `messages.jsonl` and the key that signs the contact form. Not in git. |

Content is checked when the server starts. A misspelled field, chapters that do not follow the film's time (`chapters.json` and `site.json` must list the same chapters, in the same order: every one missing on either side is named), a heading that ends in a full stop, a straight quote or apostrophe in text a reader sees, or a CV file that is not there stops it with a list of everything wrong.

## Add an employer page

Copy `content/en/profiles/example.json` to `content/en/profiles/<slug>.json`, set `"slug"` to match the file name, and rewrite the text. The slug is the address, so `content/en/profiles/acme.json` is served at `/for/acme`. Use a slug that is hard to guess if the letter should stay private. The file stays on this machine: `.gitignore` keeps every profile but `default.json` and `example.json` out of the repository. `example.json` is served at `/for/example`, and the tests and the interaction suite read the works from it, so they run the same whether or not a real profile is here.

- `"company"` is the giant word of the cover ("Hi," small above it, "I’m <first name>. <cover.display>" under it); the `h1` is that whole greeting. Without a company (the page at `/`) the giant word is his first name (the `h1` also holds the surname, visually hidden), `hero.greeting` is "Hi, I’m" and the line under it is `hero.display` ("Software engineer in Vancouver"); the page for everyone has no buttons on its cover, so `default.json` needs no `ctaPrimary`.
- The pages for one reader show what the page for everyone does not: the status row of the short answers (`"private": true` in `answers.rows`), a longer "How do I reach you?" (`privateA`) and, with `"showPhone": true`, his phone number. No page shows the email address.
- `"hide": ["trends", "performer/key"]` leaves out a work, or one chapter of a work, for that reader; the index heading ("Six things") then becomes `index.fallbackHeading` ("The work"). The works come in the order of `projects` in `content/en/site.json`, numbered 01 to 06.
- `hero.place` is the second item of the cover's second line ("Vancouver, open work permit"); without it the page says the city. The cover's first meta line, "Here for <role>", appears only with `"role"`. The chapter after a hidden one cross-fades in, since its clip no longer begins where the one before it ends.
- `"ctaPrimaryTo"` names the section the main button opens.

## The email address and the phone number

They are not in the content, which is public: the server reads them from the environment when it starts.

| Variable | What it is |
| --- | --- |
| `SITE_EMAIL` | His address. No page shows it (the form is the way to write); kept for the server's own use. |
| `SITE_PHONE` | His phone number, the "Phone" row of a page written for one reader with `"showPhone": true`. Without it the row is left out and nothing else changes. |

`make serve` reads them, with the Telegram keys, from `.env`.

## Languages

Each language is a folder of `content/` named by its code (`en`, `ru`), holding `site.json` and `profiles/`; `en` must be there. English has the addresses without a prefix (`/`, `/for/<slug>`); another language has its code in front (`/ru/`, `/ru/for/<slug>`), and `/en/`, `/en/for/<slug>` move to the addresses without it (301). Each page has `<html lang>`, the page for everyone a canonical address in its own language and `hreflang` alternates for every language it exists in, with `x-default` the English address; the sitemap lists the page for everyone once per language, each with the same alternates. A language switch (in the bar, and on the page for everyone at its top right) appears only once a second language exists. A new language folder needs a restart.

## A work

Each entry of `projects` in `content/en/site.json` is one stage: `titleClip` and `film.clip` name its media, `chapters` each have `label` (its name in the chapter row), `heading`, `caption` and `clip` (its media name; the clip's file name is the chapter's id); `facts` (three to seven) and `limit` fill the last state, "How it is built": one even grid of two columns that takes the height of the panel, each fact centred between its rules, "Where it stops" in the last cell, or across both columns as the last row when the facts are an even number. `film.published` (a fixed date) is the film's `uploadDate`; `limitThird` is the limit in third person for `llms.txt` when `limit` speaks as "I"; `summary` is two sentences in third person naming the work. There is one style for every work: no per-work colours, faces or backgrounds.

A work's chapters are defined once, in `content/en/site.json`; their timing comes only from the film's `chapters.json`. New films with other chapters are a content change: update the work's `chapters` there (ids equal the clip names), copy the delivery with `node tools/media.mjs`, run `./bin/site -check`, which names every chapter that one side has and the other lacks. A film is one continuous take, delivered by production into `media/<work>/` (`node tools/media.mjs` copies it from `production/out/`):

| File | What it is |
| --- | --- |
| `film.mp4`, `film.v.mp4` | The whole take with its music, wide (1920 x 1080) and tall (1080 x 1920). |
| `title.mp4`, `<chapter>.mp4` (and `.v.mp4`) | The take cut at its rests: the title from the first frame to the first rest, each chapter from the rest before it to its own. Each clip begins on the exact frame the one before it ends on. No sound. |
| `<name>.jpg`, `<name>.v.jpg` | Each clip's poster: its rest frame. |
| `chapters.json` | `[{ "id", "at", "seconds" }]`: where each part starts in the film and how long it is. A `loopFrom` that older deliveries carry is ignored: nothing loops. |

Encode H.264, yuv420p, faststart, and tag the colour as BT.709 (`-colorspace bt709 -color_primaries bt709 -color_trc bt709`), with the posters made through the same matrix. Untagged video is decoded by browsers with a different matrix than it was encoded with, and its colours shift against its own posters whenever the picture changes between them. The tall cut keeps the top 300 and the bottom 330 of 1920 px free for the page's heading and caption.

## How the page works

- **Slides.** Every section is one window high, a stage too: scrolling is only scrolling, nothing is pinned and nothing steps with the scroll.
- **A stage plays its film.** `stage-model.js` holds the rules as pure functions (which chapter a moment of the film is in, how full each segment is, the time left, when to play, what a press and a swipe do); `stage.js` carries them out on one `<video>` that plays `film.mp4` / `film.v.mp4` only (the chapter clips are not played; their posters serve first paint and the index). When half of the screen is in the window (for a quarter of a second) the film plays from the start, muted, through all its chapters to its last frame, where it stops with a Replay control; out of the window (under a quarter) it pauses, back in it goes on where it was; a film the visitor paused or a finished film is not started by the scroll. A chapter name jumps the film to that chapter's start and plays on; "How it is built" pauses it under the facts panel, and a chapter or a press on the film returns. Left and Right on the film or the row, a horizontal swipe on the film and a horizontal trackpad swipe step a chapter (clearly horizontal, once per gesture, never over vertical scrolling).
- **Sound.** One small control on the film's bottom-right corner on a laptop (an icon and a short word), under the film on a phone (the icon alone); when the film has ended a Replay control of the same style stands beside it. Films start muted; a press on it (or on the film while it plays muted) turns the music on for every film of the visit, with a one-second fade in; pause, mute and leaving fade out over half a second (`fadeVolume` in `stage.js` ramps `video.volume` a frame at a time). Nothing starts sound by itself; a browser that refuses it gets the film muted.
- **Scroll** (`scroll.js`). The page scrolls natively. A notch of the wheel is eased (9% of the remaining distance per frame at 60 Hz); a stream of small deltas (a trackpad and its own inertia) is followed closely instead of being smoothed twice. A new turn of the wheel only moves the goal, so the page never fights the hand. The page never moves by itself: no snapping, no settling. Page Down, Space and the arrows move one slide (one state in a stage); links glide to their target. When the layout changes (a resize, a font arriving) the window stays on what it showed. Touch scrolls natively, and so does everything with reduced motion.
- **Cursor** (`cursor.js`). An arrowhead with its tip on the pointer, set in the pointer event itself. It leans into horizontal movement around its tip, turns into a dot over anything that can be pressed, and shows a word from `data-cursor` in a pill beside it, only where the thing has no words of its own: the film canvas and the index rows (on a row the pill sits on the row's rule, never over its text). Two layers: the arrowhead's fill is drawn with a difference blend and carries a 1 px dark outline that is not blended; the dot and the pill are solid (`#f4f1ea`, text `#08080b`). Only the outer element moves; the lean, the dot and the press scale all happen around the pointer, so nothing can move the hot spot. The hover state is looked at again when the page changes under a still pointer. Fine pointers in windows of 800 px or more, not under forced colours or more contrast; in text fields the system's text cursor.
- **Type.** Archivo is self-hosted (`web/static/fonts/Archivo.woff`: the variable face, weight and width axes, subset to Latin with the typographic punctuation; licence beside it), preloaded, with `font-display: swap` and a stand-in face per weight and width tuned (`size-adjust`, metric overrides) so that the swap moves nothing. The giant words are moved left by their first capital's bearing (`data-lead`, a table in `site.css`) so their stems meet the text edge, and the cover's paragraph is as wide as its display line at most (`type.js`). The slides share a twelve-column grid; the right half starts at the seventh column. Making the font again: `pyftsubset` from fontTools (WOFF, as no brotli module is installed here).
- **Nothing loops.** A film plays once and rests on its last frame. The index preview shows posters.
- **The chapter row.** Above the film, between the sentence and the picture: one segment per chapter, each a name over a thin track (`progress` decides every fill, `stage.js` writes it as `--f` on each `.ruler__fill`, once a frame, only when it changes). A passed chapter has a full track at reduced strength, the current one fills in the accent with the film's time, a chapter ahead has an empty hairline; "How it is built" is set apart by a gap and full when current. The time left is at the right end on a laptop. The fills are `aria-hidden`; the readout is not a live region.
- **Between the works.** `nav.js` turns the bar's "Work" into a switcher ("02 / 05  Performer") while a stage is in the window: a disclosure that opens a `nav` of the works with their running times, the current one marked; on a phone one "Menu" button opens the same list with the page's sections. The list is laid over the page and moves nothing.
- **Keys and focus.** The row of a stage is one tab stop (Left and Right move along it and go to the chapter they land on); each stage starts with a "Skip this film" link; the film is one real button (Space and Enter pause and play). The stage's focus ring shows only once the keyboard has moved focus (`html.kbd`, set in `app.js` by Tab and Left and Right, cleared by any pointer press).
- **Wide and tall.** On a laptop or desktop there is one layout at every size: the work's title alone on the slides' title line, at their size; then the chapter row (the time left at its end); then the 16:9 film, as wide as the content grid and as tall as the window allows, whole. No line under the title: the chapters' captions stay in the document, and the polite live region says each chapter's name and caption once as it changes. On a phone held upright nothing of the page lies over the picture: the tall film is contained, as large as the width allows, and under it the segmented bar, then the chapter's number and name on the left and the film's controls on the right; the heading and sentence stay in the document, undrawn. The suite measures that nothing of the page meets the film's box.
- **Reduced motion.** No easing, no entrance animation, nothing plays by itself: each stage shows the poster of its last frame and a play control. Without JavaScript the chapters are text with their posters, and the film is a plain player.

- **The index.** "Six things" and `index.lead` under it, then one list of the six works, numbered 01 to 06: the work's name (`nav`) over its hook (`indexTitle`), the running time at the right. On a laptop the preview stands beside the list from the top of row 01 to the bottom of row 06, the picture filling it; every row drives it on hover and focus. On a phone the list keeps its thumbnails.
- **Stressed phrases.** `[[a phrase]]` in any text the page renders (cover, index, captions, the facts and limits, the fit, the short answers, the letter, the contact line) becomes `<em class="mark">`; one or two a paragraph. Screen readers, descriptions and `llms.txt` get the plain text.
- **The CV** opens in a new tab from every link to it; its accessible name says so.

## Testing

`make qa` builds the site, makes `media-qa/` if it is missing (synthetic films in the delivery format: plain colours, a different colour per clip, a bar that travels while a clip plays), starts the site on the first free port above 8200 with `-media media-qa` and a throwaway data directory, runs the stage's unit tests (`tools/qa/unit/`) and the interaction suite (`tools/qa/suite.mjs`), and stops the server. The suite drives headless Chrome with real input (wheel, keys, pointer moves, presses, touch) and checks one rule of `production/SITE.md` per scenario: what the canvas shows frame by frame, the clips' clocks, the page position, the cursor's drawn pixels, the layout at seven window sizes, the form. `make qa ONLY=cursor` runs the scenarios whose name contains a word. Screenshots, the server's log and a report go to `qa-out/`.

## Search and answer engines

Only `/` (and its translations) is public and indexable, and like the page it names no work. Every response under `/for/` (a page, a refused form, a redirect) carries `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet, noimageindex`, and a page the same in its robots meta; none has a canonical or structured data, and none is in the sitemap or `llms.txt`. `robots.txt` does not disallow `/for/` on purpose: a crawler must be able to fetch a page to read its noindex. A Go test checks all of it for every profile.

| Address | What it is |
| --- | --- |
| `/` | `<title>` and description from `seo` in `content/en/site.json`; canonical, `hreflang`, Open Graph and Twitter tags; the portrait preloaded as AVIF with a JPEG fallback in `srcset`; JSON-LD |
| `/og.jpg` | The share image, 1200x630: `web/static/img/share.jpg`, made from `web/static/img/share.html` (how to remake it is in that file) |
| `/robots.txt`, `/sitemap.xml` | Allow the page, name the sitemap; the sitemap lists the page for everyone once per language, with its alternates |
| `/llms.txt` | The page for everyone as plain text for language-model crawlers, third person throughout: who he is, "Questions and answers" (`seo.qa`, each answer names its subject), the page and LinkedIn. No work, no email address, no phone number, no immigration status |
| `/for/<slug>` | Link-preview tags (`og:title` "Stanislav Protasevich for <Company>", `og:description`, `og:image`, `twitter:card`), `noindex`, no canonical, no structured data. `/for` and `/for/` are the 404 page |
| `/favicon.ico` | A redirect to the SVG icon |

`/` is sent `Cache-Control: no-cache`, `/for/*` `no-store`; `llms.txt`, `robots.txt` and `sitemap.xml` `max-age=3600`.

Every address in these is built from `-base-url` (default `https://stanislavprotasevich.com`); set it when the site is served from another host. The JSON-LD of `/` is `Person`, `WebSite` and `ProfilePage` (`dateCreated` and `dateModified` from `seo`, `inLanguage` the page's language); no film and no FAQ. `person.countryCode` (`CA`) is the ISO code for the `Person`'s address. A page written for one reader has one `h1`, an `h2` per slide, an `h3` per chapter; all of it, with the chapters' captions, is text in the HTML.

## The contact form

A message is appended to `data/messages.jsonl`. To be told at once, set a Telegram bot token and chat id in the environment:

```sh
TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... ./bin/site
```

Sent: the form fades out and, in its place, "Thanks, <first name>. Your message is with me. I’ll answer within a day" (`contact.sent`, `{name}` the first word of the name, set as text) fades in, takes focus and is said politely. Not sent (no connection, or the server could not keep it): "That didn’t go through. Try again, or message me on LinkedIn" (`contact.failed`, LinkedIn a link) as an alert under the button, and every word typed stays in the fields. Without the script the confirmation comes back without the name, which is never put in the address.

The form checks its fields itself (`novalidate`; the message under the field, tied to it with `aria-invalid` and `aria-describedby`) and keeps its height when the confirmation replaces it. Without the script a refused message comes back as the page, with what was typed and the message in an alert at its field. A field people never see, a signed timestamp (a form sent within three seconds of being served is not a person) and a limit of five messages an hour per address stop careless automated posts. With `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET` set, Cloudflare Turnstile also asks for proof of a real browser (its script loads only when somebody starts using the form; a tap is needed only when Cloudflare is unsure). If Cloudflare cannot be reached the message still comes, tagged `#unchecked`. Without those two variables the form works without JavaScript, and nothing is fetched from anyone else.

Each message in Telegram carries the same details as a visit alert (place, network, device, address) and the same `#v_…` tag, one per address, so a tap on it lists that person's visits and messages.

## Visits

The page reports two events: opened, and reached a section. The log stores no IP address and sets no cookie. Readers are told apart by a hash salted per day and per server start, so it cannot be traced to a person. Browsers that send Do Not Track or Global Privacy Control are counted without being told apart.

## Visit alerts

With the same Telegram variables as the contact form, each time a person opens `/` or `/for/<slug>` a message goes to the chat (to its "Visits" topic, below): the page and the company it is addressed to, the time in Vancouver, the IP address, the country, region, city and postal code, approximate coordinates with their accuracy radius and a map link, the network (ASN), the referring site, the browser, system and device, and the preferred language. MaxMind gives an area, never a street address. Assets, `robots.txt` and the like are not announced; neither are bots (by User-Agent), the addresses in `NOTIFY_IGNORE_IPS`, nor the same address on the same page twice within 30 minutes. The page never waits for Telegram: messages go through a queue of 32, are dropped when it is full, and each send gives up after 5 seconds. A failed send is one log line, without the token.

1. **Bot.** In Telegram, message `@BotFather`, send `/newbot`, pick a name; it answers with the token (`123456:ABC...`).
2. **Group.** Add the bot to the group as a member.
3. **Chat id.** Send any message in the group (`/start@yourbot` if the bot has privacy mode on), then open `https://api.telegram.org/bot<token>/getUpdates` in a browser; the group's id is `"chat":{"id":-100...}`, negative.
4. **Databases.** Create a free GeoLite account at maxmind.com, then under *Download Databases* get *GeoLite2 City* and *GeoLite2 ASN* (the `.tar.gz`, which holds `GeoLite2-City.mmdb` and `GeoLite2-ASN.mmdb`). MaxMind updates them twice a week and its licence asks that old copies be replaced; the site reads them at start, so restart after an update. Both are optional: without one, its lines are left out.
5. **Run.**

```sh
TELEGRAM_BOT_TOKEN=123456:ABC... TELEGRAM_CHAT_ID=-100... \
GEOIP_CITY_DB=/srv/geoip/GeoLite2-City.mmdb GEOIP_ASN_DB=/srv/geoip/GeoLite2-ASN.mmdb \
NOTIFY_IGNORE_IPS=203.0.113.7,2001:db8::/48 \
./bin/site -trust-proxy
```

**Topics.** In a group with topics (a forum), the visit alerts go to the topic "Visits" and the contact messages to the topic "Messages" when `TELEGRAM_VISITS_TOPIC` and `TELEGRAM_MESSAGES_TOPIC` hold their ids (`message_thread_id`); without them, both go to the group as before. The bot must be an administrator of the group with "Manage topics". To make the two topics and learn their ids, once:

```sh
set -a; . ./.env; set +a; ./bin/site -telegram-topics
```

It creates each topic that does not exist yet (one whose variable is set, or that an earlier run made, recorded in `data/telegram-topics.json`, is left alone), prints `TELEGRAM_VISITS_TOPIC=<id>` and `TELEGRAM_MESSAGES_TOPIC=<id>` for `.env`, and never prints the token. Restart the server after setting them.

`NOTIFY_IGNORE_IPS` takes addresses and ranges, comma separated (your own, so your visits stay quiet). Behind a proxy, `-trust-proxy` is needed for the alert to see the visitor's address rather than the proxy's. At start the log says whether alerts are on and which databases loaded. Keep the token out of the repository; it is read only from the environment and never logged. The `.mmdb` files are read by the site's own small reader (`internal/site/mmdb.go`), with no third-party module.

**Privacy.** With alerts on, each visitor's IP address and its approximate location are processed on the server and sent to Telegram. Nothing of it is written to disk and no cookie is set.

## Deploy

```sh
make build
SITE_EMAIL=... SITE_PHONE=... ./bin/site -addr :8080 -content content -media media -data data
```

Put it behind a proxy that terminates TLS and add `-trust-proxy` so the form's hourly limit sees the forwarded address. Media is served with byte ranges, which video needs to seek. The binary needs `content/` and `media/` next to it; templates and static files are inside it.
