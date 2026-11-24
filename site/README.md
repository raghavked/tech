# site

The public landing page: `index.html`, one self-contained file. No build step, no dependencies,
no scripts or styles fetched: the tokens from `design/tokens.css` are copied inline, the mark from
`design/mark.svg` is inline SVG, the fonts are the system's (the app's Instrument Serif, Instrument
Sans and JetBrains Mono are not loaded here), and the only JavaScript is the theme toggle. Two
pictures sit beside it and are fetched only by whoever asks for them: `og.png` (1200 × 630, the
card a shared link shows) and `apple-touch-icon.png` (180 × 180, the home-screen icon). `og.html`
is the source both are shot from.

## Serve it

Open the file directly:

```bash
xdg-open site/index.html        # Linux
open site/index.html            # macOS
```

or serve the folder with anything static:

```bash
python3 -m http.server 8080 --directory site     # http://localhost:8080
npx serve site
```

Deploying is copying `site/` to any static host; there is nothing to compile.

## What is in it

- Hero: "One team, people and agents", the mark closing its arcs once on load (the swing is under
  the one motion guard, so `prefers-reduced-motion: reduce` shows the closed ring at rest), and the
  joining line under it.
- Four sections: the session everyone can drop into; the council, a team's models deliberating
  (`docs/19_council.md`), drawn as the table over its rounds; plan first, rate, then ship, with
  the plan card and the release gate rated on the dial's small cut; your company's own workspace
  on your own key (`docs/20_hosting.md`, "Workspaces and keys"), drawn as the workspace's Settings
  card and the demo-model notice.
- The editions row: Starter, Team, Enterprise, from `docs/18_editions.md`, each row saying what is
  built and what is owed as that document does.
- A footer with the repository, the thesis and the sections.

Light and dark both work: the dark tokens follow the system (`prefers-color-scheme`) and the toggle
sets `data-theme` on `<html>` and remembers the choice in `localStorage` under `henosis.theme`, the
key the app reads, so on one origin the page and the app keep one choice. The layout holds from
390 px to 1440 px: one side gutter for the header, the hero and every section, and below 900 px
the section links sit in a row of their own under the header that scrolls sideways when it must.

## Links

Every link goes somewhere that fulfils its label: the app at `/app/`, a section of the page, or the
repository (`https://github.com/raghavked/tech`: the README's quickstart, `docs/18_editions.md`,
the thesis, a new issue for "Talk to us"). The controls inside the figures are pictures, not links.
If the repository moves, search the page for `github.com/` and change every address together;
`apps/web/test/site.test.ts` names the same address.

## The card

`index.html` writes its canonical address, `og:url` and `og:image` from the root, because the file
does not know where it will be served. The hosted build (`scripts/vercel-build.sh`) puts the
deployment's origin in front of them (`HENOSIS_SITE_URL`, else Vercel's production domain); on any
other host, do the same by hand, since most scrapers want whole addresses.

## Editing

- Colour and type values are the design system's (`design/henosis/SYSTEM.md`); change them in
  `design/tokens.css` first and copy the value here, with each `var()` written out, so the page and
  the app agree. `apps/web/test/site.test.ts` fails when a value here is not the design's, by day
  or by night, and `apps/web/test/site.spec.ts` holds the layout at each width in a browser.
- The figures show the product as it is. When the app changes a word or a shape they draw (the
  dial, the gate's tally, the council's table), change it here in the same commit.
- Screenshots: from `apps/web`,
  `PW_CHROMIUM=$(ls -d /opt/pw-browsers/chromium-*/chrome-linux*/chrome | head -1) node shoot.design.mjs $PWD/../../site/index.html out.png 1440 900 light full`
  (and `dark`, `390 844`).
- The card and the icon, after a change to `og.html`, from `apps/web` with the same `PW_CHROMIUM`:
  `node shoot.design.mjs $PWD/../../site/og.html $PWD/../../site/og.png 1200 630` and
  `node shoot.design.mjs "$PWD/../../site/og.html#icon" $PWD/../../site/apple-touch-icon.png 180 180`.

## Hosted

On Vercel this page is the root of the one deployment that also carries the app at `/app/` and the server as a function (`scripts/vercel-build.sh`, docs/20_hosting.md); its links to the app are `/app/`.
