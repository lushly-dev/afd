# Phase 5 amendment: people add model keys in Loam, and apps use them without seeing them

Issue: [#6509](https://github.com/lushly-dev/afd/issues/6509).

| Field | Value |
| --- | --- |
| Amends | [Phase 1 specification](../1-app-contract/spec.md) (section 2's `mount`, 6.2's view requests); [phase 4 specification](../4-settings/spec.md) (3.5's tree); [phase 5 specification](spec.md) (9.3); [phase 6 specification](../6-hosts/spec.md) (3.3's `[host]`) |
| Owner | Decided 2026-12-29: people add their own keys in Loam, one for each service; Loam keeps them private and passes an app's request on, so an app uses a key and is never given one; an app says which services it works with; limits are totals, never a question for each charge. Recorded as D279 |
| Builds on | D54 (native apps are trusted code), D56, D63 and D108 (who may hold a secret), D143 and D165 (a key never enters the shell's page), D166 (where keys are kept) |

## 1. What a person gets

1. **Settings has a Keys section.** It lists the services, each "Saved" with its date or "Not added", and under them each app that asks for a key, with the service it uses.
2. **Add key opens a small window of the host's own.** It says what a key is and that using it costs money, and leads to the company's page where a person makes one. The person pastes the key there and saves. The window says it is saved, and closes. No key is ever shown again: a person replaces or removes it.
3. **An app that asks then works.** Nothing restarts.
4. **An app with no key that fits can say so,** name the services it works with, and open the Keys section when the person presses a button in it.

## 2. The parts, and what each may know

| Part | Knows a key | Does |
| --- | --- | --- |
| The shell's page (`main`) | Never | Shows the section, opens the key window, changes which service an app uses, removes a key |
| The key window | While it is typed | One form on an origin of its own. Sends the key to the host and forgets it |
| The host | Yes | Keeps the keys, decides which service an app uses, passes requests on |
| An app's server | Never | Sends its request to the host with a token of its own for this run |
| A mounted app's page, a view, an agent, a command | Never | Cannot reach any of the addresses below |
| A native app | Never | Runs in the shell's page (D54), so it can do there what the shell can: change which service an app uses, or remove a key. It cannot read one |

**What this does not hold:**

- **Programs on the person's computer.** One that runs as the same user can read that user's password store, as the no-terminal amendment's "Unchanged honest limits" say. Any local program, another account's too, can write the headers that the checks below look at, so it can change which service an app uses, remove a key, or put another in its place. It can also ask for a key window's mark while Loam runs, and use it at that window's port once Loam has stopped ([5.2](#52-the-key-window)). An app's own server is such a program.
- **Browser extensions** that the person lets read every page can read the key window.
- **What an app asks a service.** The request is matched, its body is not read ([3](#3-the-services)).

So the pass-through keeps a key out of the code, environment, files, logs and errors of apps, holds an app that uses it as meant to one service, and lets a person take the key away at once.

## 3. The services

Loam's own list, `MODEL_SERVICES` in `@lushly-dev/loam-deployment/keys`. An app or a deployment can never add to it: an app that named an address could have a key sent there.

| `id` | Title | Origin | The key goes in | Requests let through | Headers of its own |
| --- | --- | --- | --- | --- | --- |
| `anthropic` | Anthropic | `https://api.anthropic.com` | `x-api-key` | `POST /v1/messages` | `anthropic-version`, `anthropic-workspace-id` |
| `openai` | OpenAI | `https://api.openai.com` | `authorization: Bearer` | `POST /v1/responses` | None |
| `gemini` | Google Gemini | `https://generativelanguage.googleapis.com` | `x-goog-api-key` | `POST /v1beta/interactions`, `POST /v1beta/models/<model>:generateContent`, `POST /v1beta/models/<model>:streamGenerateContent`, the last one with `?alt=sse` or without | `api-revision` |

- **Only requests that make something.** A key opens a whole account. With files, batches or stored answers let through, one app could read or delete what another one keeps there. `<model>` is `[A-Za-z0-9._-]{1,128}`. The host alone reads a service's list of models, to check a new key.
- **The body is the app's.** It can ask for a costly model, for work that goes on after the app is gone (`background: true`), for an answer the service keeps, for a stored answer or file by an id it knows, and for tools the service runs. The guide tells an app to send `store: false` and no `background`: with the requests above, nothing can fetch, stop or delete such work. `anthropic-beta` is not passed on, since it opens stored files and other servers.
- **A new service or request is a change to this table,** by pull request.

## 4. What an app declares

```toml
[mount.keys]
services = ["gemini"]            # any one of these works; at least one, each once
use = "make and change pictures" # completes "Asks for a key to …"; 1 to 80 characters
```

- Optional, on a `mounted` app, in manifest versions 5 and 6, as D276's key was. An older Loam refuses a manifest that has it.
- `loam app check` refuses an unknown service and names those there are. `use` holds no control character and none that can't be seen.
- A native app has no `mount`, so it cannot declare this. Its code runs in the shell's page, where no key may be.

## 5. What a host says

A host that keeps keys sets `keys = true` in `[host]` of a version 5 deployment, written to the projection as `host.keys`. Only `static` may, for a companion on the person's own computer that serves the shell and the key window on loopback: elsewhere a browser leaves out the headers that 5.1 looks at. On `hosted` and `desktop` it is refused, with `DEPLOYMENT_KEYS_UNAVAILABLE`, until their steps ([10](#10-steps)). Without it, the section and everything here is absent.

### 5.1 For the shell

Under the deployment's base, same origin, JSON alone. No workspace can be named `api` (phase 6, 3.3):

| Request | Does | Answers |
| --- | --- | --- |
| `GET api/keys` | Reads | `KeysV1` |
| `GET api/keys/add/<service>`, opened as a window | Goes to the key window of this run | `303` |
| `PUT api/keys/apps/<instance>` with `{ "uses": "gemini" }` or `{ "uses": null }` | The person's choice | `KeysV1` |
| `DELETE api/keys/<service>` | Removes the key | `KeysV1` |

```ts
interface KeysV1 {
	version: 1;
	/** `saved` is an ISO date while the password store has the key. `checked` is false for one saved unchecked. */
	services: Array<{ id: string; title: string; saved: string | null; checked: boolean }>;
	/** `picked` is true for the host's own first pick (6), which no person chose. `lent` is false for an app whose server the host does not start (5.3). */
	apps: Array<{
		instance: string;
		services: string[];
		use: string;
		uses: string | null;
		picked: boolean;
		lent: boolean;
	}>;
}
```

- **A request is refused** unless it has one `Host` and that is the shell's, its `Sec-Fetch-Site` is `same-origin`, and, for `PUT` and `DELETE`, its `Origin` is the shell's. That stops a web page, a view and another port of this computer in a browser. [2](#2-the-parts-and-what-each-may-know) says what it does not stop.
- **These are not commands.** No agent, view or mounted app can call them, and the journal has no entry. As with D165, what decides who holds a secret is the host's.
- `uses` must be a service the app declares and that has a key when the choice is written down, or `null`. An app whose server the host does not start takes only `null`. `null` is taken whatever the password store does, so a person can always take a key from an app. An earlier choice that is still waiting for the store then changes nothing.
- **A key is removed from the password store first.** If the store does not do it, the answer is `503`, the section says so in the host's words, and the key still shows. On Linux `secret-tool` says the same of an entry that is locked as of one that is not there, so the host looks for it once more before it says that there is none.
- **`api/keys/add/<service>` answers only a window that goes there** (`Sec-Fetch-Mode: navigate`), so a script of the shell's page never learns the key window's address from it.

### 5.2 The key window

- **On an origin of its own:** another loopback port, new in each run. The shell opens `api/keys/add/<service>` with `noopener` and the size of a small window, which leads there, so a page of the shell's never holds an address that is out of date. The key window answers with `Cross-Origin-Opener-Policy: same-origin`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin` and a policy of `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`.
- **One form,** in Loam's own colours, light or dark as the computer is: the service's title, one field, **Save key**, and a link, "Get a key from Google", which opens the company's page in a tab that knows nothing of the window. It says "A key is like a password for your account with Google. What apps make with it is charged to that account." After saving, it says so and closes a moment later, where the browser lets a page do that. The field is a text field whose letters a style hides, with `autocomplete="off"` and `spellcheck="false"`: a browser offers to keep what is typed in a password field, and may then sync it.
- **An old window sends nothing.** Loam may have stopped while the window was open, and another program may have its port by then. The page has a random mark of its run. On Save it first asks for `GET /mark`, and goes on only if the answer is the same mark. That holds against a program that takes the port by chance, or that came later. [2](#2-the-parts-and-what-each-may-know) says which one it does not hold against.
- **`PUT /key/<service>`** with the key as the body, `text/plain`. It is refused unless `Origin` and `Host` are the window's own. The key is trimmed and has to be 8 to 1,280 printable ASCII characters with no space, quote or backslash (`KEY` in `services.ts`): Windows keeps 2,560 bytes, at two for each. A refusal has a code and says in plain words what to do:

  | Code | Status | When |
  | --- | --- | --- |
  | `KEY_INVALID` | 400 | It is too long, not whole, or has a space or a quote in it |
  | `KEY_REFUSED` | 400 | The company did not accept it |
  | `KEY_NOT_CHECKED` | 409 | Loam could not find out whether it works |
  | `KEY_NOT_SAVED` | 503, or 500 | The password store did not keep it, or the host could not read or write its list. It says which, and what to do. If the store did keep it and only what comes after failed, it begins with "The Google Gemini key is saved." |

- **Checked before it is kept:** one `GET` of the service's list of models. An answer that means a bad key ([5.4](#54-what-a-service-answers)) refuses it and leaves an earlier one in place: "Google did not accept this key. A new key can take a minute to work. Look at it again, or wait and press Save key." When the service can't be reached within 15 seconds or answers anything else but `200`, the window offers **Save without checking** (`PUT /key/<service>?unchecked=1`), and the section then says "not tested yet" after the date. No part of an answer is shown or kept.

### 5.3 For an app's server

Only for a server the host starts itself, since the token is given at its start. Any other app gets no first pick ([6](#6-which-key-an-app-uses)), and its row says: "It runs outside Loam, so it can't use the keys here."

The host adds two values to that server's environment, whether or not there is a key yet:

- `LOAM_KEYS_URL`: `http://127.0.0.1:<port>`, a listener for this alone.
- `LOAM_KEYS_TOKEN`: 32 random bytes for this start of this server. It stops working when that server ends, whatever the server has left running. The listener and the key window close with the host.

| Request, with `Authorization: Bearer <token>` | Answers |
| --- | --- |
| `GET /` | Always `200`: `{ "version": 1, "service": "gemini" }`, or `"service": null` with the `error` a request would get now, as below |
| `<method> /<service>/<path>` | What the service answers |

**What the host does with a request to pass on,** in this order:

1. Refuses anything with an `Origin`, a `Sec-Fetch-Site` or a `Cookie`, with more than one `Host` or `Authorization`, or with a `Host` other than its own: a browser never calls this.
2. Finds the instance by the token, compared in constant time.
3. Refuses a service other than the one the app uses at this moment.
4. Matches the method and the whole raw target against the table's own pattern, from its first character to its last. So a whole address, a backslash, a `#`, a `%`, a `//`, a dot segment and any other query match nothing. What it matched is never read as an address again.
5. Builds a new request with `https.request`: the table's origin and the matched path. Of the app's headers only `content-type`, `accept`, `content-length` and the service's own go on. Then `accept-encoding: identity` and the key's header. Not `fetch`: it unpacks an answer whose header still says packed, and quotes a header it refuses in its error. The connection goes straight to the service, with its certificate checked, whatever the environment says of either.
6. Sends the body as it comes, at most 100 MB, without keeping it. When it refuses a request itself, it answers at once, then reads what is left of the body, drops it, and only then ends the connection: one that closes sooner can lose the answer.
7. Never follows a redirect: any `3xx` is `SERVICE_FAILED`.
8. Passes back the status, the body as it comes, and of the headers `content-type`, `content-encoding`, `retry-after`, `request-id` and `x-request-id`. An answer that comes before the whole body was sent is passed on at once, and ends when that body has all come. When the app goes away, the request to the service ends too, and one that has not begun is not sent. The host sets no limit of its own to how long an answer may take: a picture can take five minutes, and Node's own limit is five.

A request that is under way when the key is taken away finishes. The next is refused.

**An error of the host's own** has the headers `x-loam-keys: error` and `x-should-retry: false`, and the body `{ "error": { "code", "message", "suggestion" } }`. The second keeps the services' own clients from sending a paid request twice.

| Code | Status | When | Can it have cost money? |
| --- | --- | --- | --- |
| `KEY_MISSING` | 409 | No service the app works with has a key, or the one it uses was removed | No |
| `KEY_OFF` | 409 | The person chose none, or has not chosen for an app that is not trusted | No |
| `KEY_NOT_FOR_SERVICE` | 403 | The app uses another service now. The message names it | No |
| `REQUEST_NOT_ALLOWED` | 404 | The request is not in the table | No |
| `CALLER_REFUSED` | 401 | A wrong token, or a request as a browser sends it | No |
| `BODY_TOO_LARGE` | 413 | Over 100 MB | No, if it said its length. Otherwise as `SERVICE_FAILED` |
| `KEY_REFUSED` | 502 | The service refused the key | No |
| `KEY_UNREADABLE` | 503 | The password store did not give it, or the host can't read what it wrote down (7) | No |
| `SERVICE_UNREACHED` | 502 | No connection to the service was made | No |
| `SERVICE_FAILED` | 502 | The connection ended before an answer, or the service sent the request elsewhere | Yes |
| `SERVICE_ERROR` | The service's own | The service's error may repeat part of the key, so the host's words are in its place ([5.4](#54-what-a-service-answers)) | As the service says |

The suggestion for the first two and for `KEY_REFUSED` names Settings, then Keys. No error, log line or thrown message holds a key, a token, a header of the request or a body.

### 5.4 What a service answers

- **A bad key** is a `401`, or Gemini's `400` whose `error.details` have the reason `API_KEY_INVALID`. It becomes `KEY_REFUSED`, and nothing of the answer is passed on. A `403` is not one: services send it for billing, a country or a policy, and the person needs to read why.
- **Any other answer from 400 up** is read first, to 64 KB. One that holds 12 characters in a row of the key keeps its status and gets the host's own words in place of its body (`SERVICE_ERROR`), and so does one that is longer or packed in any way, which nobody looked through. Some services repeat part of a key in an error.
- Gemini's `400` was seen from the service itself, as was part of a made-up key in OpenAI's `401`. The rest is from the services' documentation.

## 6. Which key an app uses

1. **What is written down for it.** A person's choice, None too, or the host's first pick below. While that service has no key, the app has none: Loam does not move an app to another company by itself. The key's return brings it back.
2. **With nothing written down, a trusted app** whose server the host starts gets the first of its services that was given a key. The host writes that down, marked as its own pick. A later key, a replaced one or a removed one changes nothing for it.
3. **With nothing written down, any other app** gets none.

- **It is written for one app:** the instance and the app's own id. It counts only while that instance is that app and the app still declares the service, so another app that later takes the name starts with nothing.
- **Trust is the deployment's `trusted` here.** An owner's own answer is kept in the workspace, where the host does not look. When an owner takes trust away in Loam, the shell sends `{ "uses": null }` for that app, and says "It uses none of your keys." It asks for no list first, so a locked password store is no reason that an app keeps a key. If the host does not take it, the shell says that the app may still use a key, and where to look. An owner may also have said no before this host kept keys. Or they said it by a command, which the host does not hear of either. So the section, when it first opens and before anybody can add a key in it, sends the same for each app that has that no and either no key or the host's own pick. A key that a person chose for such an app stays: that is the later word. An owner who trusts an app that the deployment does not chooses in the section.

## 7. Where the host keeps things

- **Keys:** the operating system's password store (D166), service `loam-keys`, account `<service>`. Without one, saving fails closed and says what is missing. A host whose state is not in its usual folder, such as a trial or a test, adds `-` and eight characters made from that folder's path to the service's name, as `keychain.rs` does: it never touches the keys a person uses. The store alone says whether there is a key, and a host uses what it read there for at most a minute.
- **Dates, whether a key was checked, and what is written down for each app:** a file in the host's own state, owner-only, with no key in it. A damaged one is never taken for an empty one, since that would undo a person's None: the host puts a copy of it aside with `.damaged` after its name, and writes a new one in which every app has None. Until it can do both, no app gets a key. One that the host can't open or write is `KEY_UNREADABLE`, and the words name the file.
- **Never:** in a page of the shell's, a command, the journal, a log, a manifest, a deployment file, an environment, or an answer.

## 8. The section

`loam.keys`, "Keys", described as "Your own keys for AI services, for apps to use without seeing them", after Automations, with an element of its own in the `settings` chunk's lazy part, as `loam-automations-section` has.

- **Above both:** "A key is like a password for your account with an AI service. What apps make with it is charged to that account. Loam keeps it encrypted and never shows it to an app."
- **Keys:** a row for each service. "Not added" has **Add key**. "Saved December 29, 2026", as the person's own language writes a day, with "not tested yet" after it where that is so, has **Replace** and **Remove**. Remove asks in the row itself, "Remove the Google Gemini key? Pictures stops using it.", with **Remove key** and **Keep it**, and the focus on the second. After Add key or Replace the row says "Finish in the window that opened. No window? Allow pop-ups for Loam." The shell can't tell whether a window was stopped.
- **Which key each app uses:** a row for each app, "Asks for a key to make and change pictures. Works with Google Gemini.", and a menu of the services it works with that have a key, and None. With no fitting key it has no menu and says "Needs a Google Gemini key.", or "Needs a key from Anthropic, Google Gemini, or OpenAI." Two instances with one title are told apart as elsewhere in Loam.
- **What a change did** is said under both lists, so that nothing the person is about to press moves.
- **It reads again** when the window gets focus or is shown again while the section shows, so a key added in the other window appears.
- A host that does not answer: "The keys could not be read.", with the reason, and **Try again**.

## 9. From an app's page

A view may send `dev.loam/open-keys`, with no parameters. After the person's own press in that page (D277's rule for a press) the shell opens the Keys section. Without a press it is refused. The sandbox's proxy vouches for this request as it does for `ui/download-file`, and counts its presses apart, so a file saved a moment before does not use up the press. A host without `host.keys` refuses it with `-32601`. No capability says whether it is there, since the first load is at its size limit: an app's server knows from `LOAM_KEYS_URL`, and tells its page. The view learns nothing about the keys: its server tells it what `GET /` says.

## 10. Steps

| Step | Holds | State |
| --- | --- | --- |
| 1 | `MODEL_SERVICES`; `[mount.keys]`; `host.keys`; the key window and the pass-through as `@lushly-dev/loam-deployment/keys`, a folder of `dist` that needs only Node, so that a companion can use it as it uses `frame-policy.js`; the section; `dev.loam/open-keys`; the tests of [11](#11-what-holds-it) | In progress |
| 2 | The desktop: its Rust host passes requests on, the key window is `host-setup`, and Loam's own agent and the apps share a service's key. Amend this document first | Not started |
| 3 | A person's own keys on a hosted Loam | Not planned. D177 stays |

Not here: more than one key for a service, a key for one project, and totals across apps ([#5671](https://github.com/lushly-dev/afd/issues/5671)).

## 11. What holds it

| # | Someone tries | What stops it | Test |
| --- | --- | --- | --- |
| K1 | To read a key from the shell, an app, an agent or an app's server | It is in none of them (2, 7) | A canary key is searched for in every answer, header, log line, environment, file and the journal after a full run |
| K2 | To have a key sent elsewhere: another host, a redirect, a path that turns into one, a header, a query | 5.3's steps 4, 5 and 7 | A table of paths and headers against a service that records what it gets |
| K3 | To use a service the person did not give the app, or go on after it was taken away | 5.3's steps 2 and 3 | Two apps, two services, and a change between two calls |
| K4 | To reach the pass-through or the key window from a web page | 5.3's step 1; 5.2's checks | Requests with another `Origin`, another `Host` and `no-cors` |
| K5 | To change what an app uses, as an agent, a view or a mounted app's page | 5.1: no command; a view's frame connects to nothing | The command list has none, and a request without the shell's `Origin` is refused |
| K6 | To learn a key from what a service answers | 5.4 | A service that repeats the key, whole and in part, in a `401`, a `400` and a `500` |
| K7 | To name an address of its own | 3 and 4 | `loam app check` refuses it |
| K8 | To get the key from a window that was left open, by taking its port, as a program that has not asked for the mark before | 5.2's mark | The host stops, another server takes the port, and Save sends it nothing |
| K9 | To get another app's key by taking its instance's name | 6 | Two apps under one name, one after the other |
| K10 | To move an app to another company without the person | 6 | A key is removed, replaced and added again, with two services saved |
