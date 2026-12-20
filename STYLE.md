# KAMI Bot — Style Guide

> Every agent touching this codebase MUST follow these rules. No exceptions.
> Consistency is non-negotiable.

---

## Message Structure Patterns

### Pattern A — Status Header + Body (most commands)

```
{emoji} *{ALL-CAPS STATUS}*

{body with *bold* labels and `inline code` for commands/values}

> _{tsotsitaal closer — only if it earns its place}_
```

**Example:**
```
✅ *SUCCESS*

👤 *MEMBER ADDED*

🎖️ @27833882383
🏷️ *Role:* officer
📅 *Joined:* 20/09/2026

> _Added to the crew, lekke_
```

### Pattern B — Crew Success (structured with action emoji)

```
✅ *SUCCESS*

{action emoji} *{ACTION NAME}*

{details with emoji + *bold* labels}

> _{italicized tsotsitaal closer — only if it earns its place}_
```

**Action emojis:**
- Member added: `👤`
- Member removed: `👤`
- Promoted: `⬆️`
- Demoted: `⬇️`
- Role updated: `🏷️`
- Application started: `✅`
- Application submitted: `✅`
- Member accepted: `🎉`
- Application denied: `❌`

### Pattern C — Helpful Error (ALL commands, no exceptions)

Every error MUST tell the user **what went wrong** AND **how to do it right** (never leave them guessing).

```
❌ *ERROR*

{clear explanation of what went wrong}

> 💡 *Try:* `{prefix}{command} {correct-syntax}`
> *Example:* `{prefix}{command} {realistic-example}`
```

**Example:**
```
❌ *ERROR*

That phone number looks off: `abc`

> 💡 *Try:* `!add <phone number>`
> *Example:* `!add +27 83 586 9588`
```

### Pattern D — Config/Status Display

```
{emoji} *{FEATURE NAME}*

*Status:* ✅ Enabled / ❌ Disabled
*Action:* `{value}`

📱 *Usage:*
• `{commands}`

> 💡 _{tsotsitaal tip}_
```

### Pattern E — DM Document/Form (crewForms only)

```
━━━━━━━━━━━━━━━━
*BOLD TITLE*
━━━━━━━━━━━━━━━━

_{subtitle}_
{emoji} {role} {emoji}

━━━━━━━━━━━━━━━━

{content}

━━━━━━━━━━━━━━━━

{instructions}

_{tsotsitaal closer — only if it earns its place}_
```

---

## Formatting Rules

### WhatsApp Formatting

| Format | Syntax | Example |
|--------|--------|---------|
| Bold | `*text*` | `*SUCCESS*` |
| Italic | `_text_` | `_lekke_` |
| Strikethrough | `~text~` | `~removed~` |
| Mention | `@number` | `@27833882383` |
| Code/Command | `` `text` `` | `` `.crew accept <UID>` `` |

**NEVER use:**
- `**bold**` (Markdown — WhatsApp doesn't render it)
- `_italic_` with double underscores
- Box-drawing characters (`│`, `═`, `╔`) — they render as `????` on Android WhatsApp

### Command References

When a message instructs the user to run a command, always use backtick code blocks — NOT bold:

```
✅ Accept: `.crew accept SS-4FK2X`
❌ Deny: `.crew deny SS-4FK2X <reason>`
```

**NEVER use bold for command references:**
- ❌ `*.crew accept <UID>*` — bold looks like regular emphasized text
- ✅ `` `.crew accept <UID>` `` — backticks render as monospace, visually distinct as a command

### Separators

| Type | Character | Where |
|------|-----------|-------|
| Primary | `----------` (10 hyphens) | Group messages, menus, status displays |
| Heavy | `━━━━━━━━━━━━━━━━` (16 full-width) | DM documents only (application forms, hired/denied DMs) |

The primary separator is defined as `const SEP = '----------'` in `utils/format.js`.
The heavy separator is hardcoded only in `crewForms.js`.

### Labels

Always bold with colon:
```
*Label:* value
*Applicant:* 27833882383
*Team:* KSSMP
*Status:* pending
```

### Lists

Use `•` or `-` prefixes:
```
• Item one
• Item two
```

### Double Newline

Use `\n\n` to separate logical sections. Use `\n` for lines within a section.

---

## Emoji Mapping

| Category | Emoji | Usage |
|----------|-------|-------|
| Success | `✅` | All success confirmations |
| Error | `❌` | All error messages |
| Warning | `⚠️` | Warnings, cautions, status alerts |
| Info | `ℹ️` | Informational messages |
| Security | `🚫` | Security actions (kick, ban, block, anti-features) |
| Admin | `🛡️` | Admin-only permission messages |
| Owner | `👑` | Owner-only permission messages |
| Group | `👥` | Group-only context messages |
| Bot Admin | `🤖` | Bot needs to be admin |
| DM | `💬` | Private/DM-only messages |
| Loading | `⏳` | Processing/waiting messages |
| Application | `🆔` | App ID references |
| Team | `🏷️` | Team/role references |
| Member | `👤` | Member actions |
| Event | `📅` | Event-related |
| Roster | `📋` | List/view actions |
| Promote | `⬆️` | Promotion actions |
| Demote | `⬇️` | Demote actions |
| Hired | `🎉` | Acceptance celebrations |
| Denied | `❌` | Denial actions |
| Link | `🔗` | Links and invites |
| Clock | `⏰` | Time references |
| Calendar | `📅` | Date references |

---

## Role Emoji Map

| Role | Emoji |
|------|-------|
| leader | `👑` |
| co-leader | `⭐` |
| officer | `🎖️` |
| member | `👤` |

---

## Tsotsitaal Closers

Always italic. Always pick from the SLANG arrays in `utils/format.js`.

### NATURAL SLANG RULE (non-negotiable)

Slang must be **woven into the sentence**, never bolted on as a placeholder.
Real tsotsitaal/Iscamtho speakers mix English, Zulu, Sotho and Afrikaans
mid-sentence — a sentence reads like speech, not like a template with a
random word stapled to the end.

**Position facts (corpus-grounded — see `utils/slang.js`):**
- Clause-INITIAL particles: *Eish, Ag no man, Hayibo, Awu, Yoh, Tjo, Sho, Ja-nee* — they OPEN a line, never end one
- Sentence-FINAL tags: *hey, shame, man, mos, ne, boet, chommie, ek sê, yazi* — they CLOSE a line, never open one
- *mxm* is non-initial (never starts a line)
- *ek sê* sits at the start OR the end of a statement

**Use the `voice.*` helpers** (`utils/slang.js`) — they return position-correct, natural chunks:
```js
const { voice } = require('../../utils/format');
voice.tag('neutral')   // sentence-final tag: hey, man, ne, boet, yazi
voice.tag('affirm')    // sentence-final: lekke, kiff, kwaai, mos
voice.openErr()        // clause-initial opener: Eish, Ag no man, Hayibo
voice.mate()           // age/gender-neutral address: my bru, chommie, china
voice.line('err', 'body')  // composed natural line, body stays byte-identical
```

**Wrong** (placeholder-style — FORBIDDEN):
```
❌ ERROR

_Couldn't add them, yoh_        ← random word stapled on
_Antitag turned ON moegoe_      ← slang dropped where it doesn't fit
```

**Right** (woven):
```
❌ ERROR

Eish — couldn't add them, hey
_Let you through to apply, my bru — lekke_
```

### WHEN A CLOSER EARNS ITS PLACE (non-negotiable)

A closer is a piece of speech, not a stamp. Use it only when the line
carries something the words alone don't. **Never end every message with
one** — a closer bolted onto every reply stops reading as speech and
starts reading as a template.

**Use a closer when:**
- The line is an emotional beat — failure, sympathy, hype, a taunt
  (`_Couldn't delete that message, shame_`, `_You passed, lekke!_`)
- The line is a complete human sentence and the tag adds the feeling
  (`_Ag no man, the deploy took forever, but it's sorted now, shame_`)

**Skip the closer when:**
- The line already speaks SA — another `voice.*` call or slang word in
  the same message (`_${voice.lead('affirm')} — group looking fresh_`)
- The line already ends on a tag — no double closers
  (`No admins in this group, shame` is enough, don't add another)
- The line is an instruction, usage or hint
  (`_Tag a user to exempt_`, `_Use .snipe <number> for details_`)
- The line is a factual status one-liner where the words say it all
  (`✅ SUCCESS\n\nAntilink turned ON`)


### Core arrays

| Context | SLANG Key | Example |
|---------|-----------|---------|
| Casual closer | `SLANG.vibe` | `_{sho}, done_` |
| Success | `SLANG.good` | `✅ Done {lekke}` |
| Error | `SLANG.error` | `❌ {moegoe} — couldn't do it` |
| Addressing user | `SLANG.friend` | `Provide a team {laaitie}` |
| Greeting | `SLANG.greeting` | `_{howzit}, good luck!_` |
| Goodbye | `SLANG.bye` | `_{totsiens}!_` |
| Yes/Agreement | `SLANG.yes` | `{yebo}, confirmed` |
| No/Disagreement | `SLANG.no` | `{hayi}, not today` |
| Thanks | `SLANG.thanks` | `_{enkosi} for that_` |
| Intensity | `SLANG.intensifier` | `That's {lank} good` |

### Energy arrays

| Context | SLANG Key | Example |
|---------|-----------|---------|
| Roast (someone did something wild) | `SLANG.roast` | `yoh the audacity 💀` |
| Dismiss (blocking/shutting down) | `SLANG.dismiss` | `nah not happening 💀` |
| Protected (handled successfully) | `SLANG.protected` | `sorted lekke ✅` |
| Warning (one more time and...) | `SLANG.warning` | `one more time and see what happens 💀` |
| Celebration / hype | `SLANG.hype` | `ngeke ke! 🔥` |
| Confusion / disbelief | `SLANG.confused` | `bathong what just happened 💀` |
| Sadness / sympathy | `SLANG.sad` | `yoh that's heavy hey 😔` |

### When to use each energy array

| Situation | Array | Example |
|-----------|-------|---------|
| Someone tries to kick/demote protected member | `SLANG.roast` | `yoh the audacity 💀` |
| Blocking a command (permission denied) | `SLANG.dismiss` | `nah not happening 💀` |
| Protection event resolved | `SLANG.protected` | `sorted lekke ✅` |
| Warning violator before escalation | `SLANG.warning` | `one more time and see what happens 💀` |
| Successfully completed a task | `SLANG.hype` | `ngeke ke! 🔥` |
| Something doesn't make sense | `SLANG.confused` | `bathong what just happened 💀` |
| Bad news / denial | `SLANG.sad` | `yoh that's heavy hey 😔` |

### Emoji guide (Gen Z South African)

| Emoji | Meaning | Use when |
|-------|---------|----------|
| 💀 | "I'm dead" (laughing) | Someone did something wild, ironic humour |
| 😭 | Emotional / crying laughing | Dramatic reactions, disbelief |
| 💪 | Strong / sorted | Protection success, handled it |
| 📸 | Caught in 4k | Someone caught doing something wrong |
| 🔒 | Locked / protected | Security actions |
| 🔥 | Hype / fire | Celebrations, success |
| 🎉 | Celebration | Welcome, accept, good news |
| 👑 | Owner / boss | KAMI references, authority |

**Usage in code:**
```js
const { pick, SLANG } = require('../../utils/format');
// Casual closer:
`_${pick(SLANG.vibe)}, done_`
// Error:
`❌ ${pick(SLANG.error)} — couldn't add member`
// Roast someone:
`🚫 ${pick(SLANG.roast)}`
// Dismiss attempt:
`_Try again ${pick(SLANG.dismiss)}_`
// After handling protection:
`_KAMI's people stay protected ${pick(SLANG.protected)}_`
```

---

## Header Format

ALL CAPS, emojified, bold:

```
✅ SUCCESS
❌ ERROR
⚠️ WARNING
🚫 SECURITY
📋 PENDING APPLICATIONS
🏷️ TEAM MAPPED
⬆️ PROMOTED
⬇️ DEMOTED
🎉 MEMBER ACCEPTED
❌ APPLICATION DENIED
✅ APPLICATION STARTED
✅ APPLICATION SUBMITTED
```

---

## DM vs Group Differences

| Aspect | Group | DM |
|--------|-------|-----|
| Reply style | `sock.sendMessage(from, { text }, { quoted: msg })` | `sock.sendMessage(targetJid, { text })` |
| Separator | `----------` (primary) | `━━━━━━━━━━━━━━━━` (heavy, for documents) |
| Mentions | `mentions: [jid]` array required | Not needed (1:1) |
| Quote | Always quote the triggering message | No quoting |

---

## Code Style

### File Structure

```js
/**
 * Command Name — Brief description
 * Usage: .command <args>
 */

const database = require('../../database');
const { bold, pick, SLANG } = require('../../utils/format');

module.exports = {
  subName: 'commandname',  // null if standalone
  name: null,               // null if sub-command
  aliases: ['alias'],
  category: 'crew',
  description: 'Short description',
  usage: '.command <args>',
  groupOnly: true/false,
  ownerOnly: true/false,

  async execute(sock, msg, args, extra) {
    try {
      // Implementation
    } catch (error) {
      console.error('Command error:', error);
      await extra.reply(`❌ ERROR\n\n${pick(SLANG.error)} — couldn't do the thing`);
    }
  },
};
```

### Error Messages

Always follow this pattern:
```js
await extra.reply(
  `❌ ERROR\n\n` +
  `What went wrong description\n\n` +
  `Usage: .command <args>`
);
```

### Success Messages

Always follow this pattern:
```js
await sock.sendMessage(extra.from, {
  text:
    `✅ SUCCESS\n\n` +
    `{ACTION EMOJI} {ACTION NAME}\n\n` +
    `👤 @{targetNum}\n` +
    `🏷️ Details: *value*\n\n` +
    `_{pick(SLANG.vibe)}, closer text_`,
  mentions: [targetJid],
}, { quoted: msg });
```

---

## Forbidden Patterns

1. **No box-drawing characters** — `│`, `═`, `╔`, `╗`, `╚`, `╝`, `║` render as `????` on Android
2. **No Markdown bold** — `**text**` doesn't render in WhatsApp
3. **No double underscores for italic** — `__text__` doesn't render
4. **No all-lowercase headers** — always ALL CAPS: `✅ SUCCESS` not `✅ success`
5. **No bare numbers in messages** — always format: `*27833882383*` or `@27833882383`
6. **No bolted-on closers** — a tsotsitaal closer only when it earns its place (see *WHEN A CLOSER EARNS ITS PLACE*); never one on every message, never on instructions, hints or factual status lines, never stacked on a line that already ends on a tag
7. **No inconsistent separators** — use `----------` for groups, `━━━━━━━━━━━━━━━━` for DM documents only
