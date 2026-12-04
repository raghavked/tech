# Notifications when the app is closed

An approval that waits all night because nobody knew is the product failing at its one job.
This is how Henosis reaches a person whose app is closed: a web push to the devices they
turned it on for, and a mail when the server has a mailer and no device was reached.

The inbox is still where every notice is kept (`packages/server/src/notify.ts`). What is
described here is the small part of it that leaves the server.

## What is sent

Only a thing that waits on that person:

| Thing | Sent to |
| --- | --- |
| An approval | each person in the session who can vote on it (observers cannot) |
| A plan to rate | each person in the session who can rate it |
| A handoff | the person it is offered to |
| A question the desk asks | the person it is asked of, by name |
| A mention in a group | the person mentioned |
| A spend limit that stopped a session | the person whose session it stopped, once per limit and period |
| An invitation to a private session | the person put on its list, once |

Nothing else is sent. A finished turn, a person joining, a contention, a blocked path, a
skill or a benchmark raised to leads, a spend warning, an admin's notices and the desk's
reminders of a thing already told stay in the inbox and in the app. The rule is one function,
`waitsOn` in `packages/server/src/reachRules.ts`.

One notice per thing. A notice carries the thing's tag, so a repeat replaces the one on
screen. When the thing is answered anywhere (the approval is decided, the plan rated, the
handoff taken, the person reads it in the inbox, the person leaves the workspace), what is
still queued is dropped and what a device already shows is withdrawn.

## What a notice says

The sentence the inbox already has: who, verb, what ("Bo's agent wants to run pnpm test.")
and, for a session, the session's title. A click opens the thing: the session with the
approval or the plan, the group with the mention, the inbox for a question.

A notice never carries the free text beside the sentence: not the message a mention was in,
not a guard's reason, nothing the agent said. For a private session it carries neither the
title nor what the agent wants to do: "Cy's agent wants your approval in a private session."
It carries no secret and no token.

A web push is encrypted for the one browser it goes to, so the push service that carries it
cannot read it. A mail is as private as mail is.

## Turning it on, as a person

Settings, Notifications, "When the app is closed".

- **Turn on notifications on this device.** The browser asks for permission then, and only
  then: nothing asks on load. The device joins the list.
- **Your devices.** Each with when it was last reached. Remove any of them from any other.
  "Turn off on this device" removes this one and ends the browser's subscription.
- **Send a test notice.** One notice to this device, so you see it arrive.
- **Quiet hours.** A start and an end in your own time zone, off by default. During them
  everything is held, mentions too, and at the end one summary is sent: "3 things wait on
  you." with the count of each kind. A thing answered during the night is not in it, and one
  thing held is sent as itself.
- **Email.** On by default where the server can mail and your address is confirmed.

The switches above them on the same page (Approvals, Handoffs, Mentions and the rest) and the
pause in the tray apply to push too: a device is sent nothing of a kind it has switched off,
and nothing while it is paused except mentions. Those choices are per device, as before.

A browser is one person's at a time. If someone else signs in on it and turns notices on,
it leaves the first person's list. Signing out does not turn notices off: on a shared
computer, turn them off first.

## Mail

Mail is for the same things, sent only:

- to a proven address: with built-in accounts, after the mailed code was entered; with single
  sign-on or Supabase, the address the provider marked verified in the person's sign-in. A
  dev-mode name proves nothing and is never mailed;
- when the person has no device the server can reach, or no device was reached within ten
  minutes of the thing (the push service did not accept the notice);
- at most once per thing, and at most one mail per person in fifteen minutes. What arrives
  meanwhile goes as one summary when the fifteen minutes are over;
- outside the person's quiet hours. What they held goes as one summary at their end.

Each mail has a plain-text part that reads whole and a simple HTML part, a link to each
thing, and a "Stop these emails" link. That link needs no sign-in: it carries a token signed
with the server's secret that names the person and nothing else. Following it turns the mails
off and shows a page with a button to turn them on again. Mail clients that show their own
unsubscribe button use the same address (`List-Unsubscribe`, one click).

## Setting it up

### Web push

The server signs each push with a key pair of its own (VAPID, RFC 8292). No account with
anyone is needed and no service of ours is involved: the server talks to the push service of
the person's browser directly.

```
henosis vapid
```

prints a new pair. Set both lines where the server's environment is set, with a contact a
push service can write to:

| Variable | Value |
| --- | --- |
| `HENOSIS_VAPID_PUBLIC_KEY`, `HENOSIS_VAPID_PRIVATE_KEY` | the two lines `henosis vapid` printed. Both or neither. The private key is a secret |
| `HENOSIS_VAPID_SUBJECT` | `mailto:you@example.com` or an `https:` address. Without it the address in `HENOSIS_MAIL_FROM` is used, and without that a placeholder that Safari's push service may refuse |
| `HENOSIS_PUSH_HOSTS` | optional; more push hosts, `host` or `host:port`, by comma. Only for a push service of your own or a test |

- **The hosted function** (`api/server.ts`) and **`henosis serve --store postgres`** (the
  compose file): set the pair. Without it push is off and Settings says so. The pair is not
  kept in the database.
- **`henosis serve` on a folder store**: nothing to set. A pair is made on first start and
  kept beside the store in `vapid.json`, readable by its owner alone, as `keys.secret` is.
  Variables in the environment win over the file.

Changing the pair ends every subscription made with the old one. People turn notifications
on again on each device; a device that still holds an old subscription shows "The push
service refused the last notice" on the list.

The web app must be served over https (or on `localhost`) for a browser to offer push at all.

### Mail

| Variable | Value |
| --- | --- |
| `HENOSIS_SMTP_URL`, `HENOSIS_MAIL_FROM` | the mailer and the sender, as for built-in accounts |
| `HENOSIS_APP_URL` | where people reach the app, such as `https://henosis.example.com/app`. The links in a mail point there, and the stop link at `/api/push/mail/stop` on the same origin |
| `HENOSIS_KEYS_SECRET` | already set where keys are sealed. The stop link is signed with it (or with the push private key when there is none) |

All of them are needed. With any missing, nothing is mailed and Settings says "This server
sends no email."

## What the server does

- **Devices** are per person: a document of the person's own, `devices-<hash of their id>`,
  with their quiet hours and mail switch. Ten devices a person at most; the oldest makes
  room. The keys a browser gives (`p256dh` and `auth`) are sealed with the server's sealing
  secret before they are stored, and opened only in memory to encrypt a notice
  (`docs/07_security_and_compliance.md`, "The sealing key"). On a server with no sealing
  secret at all they are stored as given, as before.
- **Signing out** on a device ends that device's notices. The web app ends the browser's
  own subscription and takes the device off the person's list; with built-in accounts the
  sign-out route does it (`POST /api/account/signout { deviceId }`), and "Sign out
  everywhere" takes every device of the person off. A sign-in that ends some other way (a
  token that ran out, a logout the provider sent) does not: the device stays on the list
  until the person turns it off or the push service says it is gone.
- **The queue** is a store document, `push-queue`. A notice becomes jobs in it and the event
  that caused it goes on at once: nothing is sent from the event path. What was queued before
  a restart is sent after it.
- **Retries.** A send that fails (the push service is down, answers 429 or 5xx, or the mailer
  fails) is tried again after 30 seconds, then twice as long each time, an hour at most, and
  for as long as the push service asks when it says. A day after the thing was told it is
  given up. A push service also keeps an accepted notice for a day for a device that is off.
- **A subscription that is gone.** When the push service answers 404 or 410 the device is
  removed from the list. A refusal that is not that (a 403 after the key pair changed) drops
  the notice, keeps the device and marks it on the list.
- **Where the server dials.** A push endpoint is an address a person hands the server, so it
  is treated as outbound data. Only https addresses of the push services browsers use are
  saved and dialled: `fcm.googleapis.com` (Chrome and browsers built on it),
  `updates.push.services.mozilla.com` (Firefox), `web.push.apple.com` (Safari) and
  `*.notify.windows.com` (Edge), plus what `HENOSIS_PUSH_HOSTS` names. Anything else is
  refused with a sentence when the device is saved, the list is checked again each time a
  notice is sent, and a redirect is never followed. This holds on every server, a server of
  workspaces included.
- **Tenancy.** A notice is sent for what is in a person's inbox and nothing else, so the
  inbox's rules are the rules here: a person outside a workspace is told nothing about it, a
  person taken out of one is told nothing more and what was queued for them is dropped, and a
  private session's notice goes only to its list. A person's devices, quiet hours and mail
  switch are theirs alone: the routes answer the person signed in and say 404 for anybody
  else's device.

Routes, all under the person signed in except the stop link: `GET /api/push`,
`POST /api/push/subscribe`, `PUT` and `DELETE /api/push/devices/:id`,
`POST /api/push/devices/:id/test`, `PUT /api/push/prefs`, and `GET` or
`POST /api/push/mail/stop?t=<token>` (`packages/server/src/pushApi.ts`).

The encryption is RFC 8291 (`aes128gcm`, RFC 8188) and the signature RFC 8292, written with
`node:crypto` in `packages/server/src/webpush.ts` with no dependency added, and tested
against the RFCs' own examples (`packages/server/test/webpush.test.ts`).

## The desktop and mobile apps

- **Desktop.** The shell has no push manager in its webview. It shows native notifications
  from the inbox while it runs, as before; nothing here changes that, and Settings there says
  the browser cannot receive notices while the app is closed.
- **Mobile.** The shell registers with APNs or FCM and posts its token to the same
  `POST /api/push/subscribe`. The token is kept and shows on the person's list, marked as one
  this server cannot send to: delivering to APNs or FCM needs an Apple or Google credential
  of the operator's, which is not built. Until then the mobile shell polls the inbox while it
  is open, as before. A phone's browser can use web push like any other (on iOS, once the app
  is added to the Home Screen).

## What is not done

- Delivery by a real browser push service has not been exercised. The tests run the server
  against a stand-in push service and open what it sent with the subscription's keys; the
  browser flow hands the app's service worker a push the way Chromium's own tooling does.
  Nobody has yet watched a notice arrive in Chrome, Firefox, Safari or Edge from a deployed
  server.
- Native push to the mobile shell (APNs, FCM), as above.
- A withdrawal is not sent to Safari: its push service ends a subscription that is pushed to
  without showing anything. There an answered thing stays on screen until it is dismissed,
  and a click on it opens the thing as decided. The summary after quiet hours is not
  withdrawn anywhere.
- Signing out does not end the device's subscription.
- Quiet hours are one window a day, the same every day. Across a clock change the end may be
  an hour out, once.
- The kinds a person switches off are kept per device, so mail follows them only loosely: a
  kind every one of the person's devices has switched off is not mailed.
- A mail is not signed or encrypted by Henosis beyond what the mailer and the receiving
  server do.
- The follow-up reminders of the desk (`25_desk_and_followups.md`) stay in the inbox. They
  are about a thing that was already sent once.
