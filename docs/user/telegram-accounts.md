# Telegram accounts

A bot can read Telegram chats from a person's own Telegram account, such as family groups and
channels. The account is logged in on the server's account vault; the bot receives the messages of
the chats you turn on, and nothing else. In this version an account only reads.

Open **You → Telegram accounts**.

## Set up the Telegram app once

Telegram lets a program log in only through an app registered at
[my.telegram.org](https://my.telegram.org). Sign in there with your own number, open **API
development tools**, create an app, and paste its **API ID** and **API hash** into the two fields.
One app serves every account you connect.

## Connect an account

1. Select **Add account**, pick the role and the bot that receives the chats, then **Log in to
   Telegram**. **Read only** never writes to Telegram. **Desk** is for an account a bot will later
   answer from; for now it reads too.
2. On a computer, scan the QR code with the phone that has the account: in Telegram open
   **Settings → Devices → Link Desktop Device**. On a phone, or when nobody can scan, type the phone
   number and then the code Telegram sends to the account, and the two-step verification password
   if it has one.
3. Check the name on the confirm step. A QR code logs in whichever account scans it, so the name
   tells you the right person scanned. Select **Connect**.

The account appears in Telegram's own **Devices** list as `rejects`. Ending that session in
Telegram disconnects it here; the account page then offers **Log in again**.

## Choose chats

The account page lists groups and channels. Set a chat to **Read** and its bot starts receiving
new messages and reads back recent history: up to 2,000 messages or 90 days in a group, 300 posts
or 180 days in a channel. Private chats stay hidden until you select **Show people**.

A chat goes to one account at a time. When a desk account of the same bot can also see chats
another account reads, the top row offers to move them in one step; the history already read
stays with the bot.

**Pause** stops new messages and history reads until you resume; the bot then reads what it missed.
**Disconnect** logs the session out and removes the account and its chat choices; what the bot
already received stays. If Telegram does not answer the logout, a warning says so: end the session
in Telegram under **Settings → Devices**.

## What the bot learns

Each night, while the nightly memory check is on, the bot reads the answers you wrote yourself in
its chats and proposes notes: how you write, standing answers to questions parents ask, and facts
about the place. They wait on the bot's **Memory** screen under **From Telegram**. **Accept** keeps
one as your own note, **Edit** changes it first, **Reject** drops it for good. Nothing is kept
before you decide. A proposal never holds a number that only someone else wrote, and it leaves out
the names of people in the chat unless you wrote them too. Check names before you accept: children's
names, and some case forms such as Ользі for Ольга, can still slip through.
Messages stored before learning arrived are skipped, because the bot cannot tell which of them you
forwarded.

## Attendance and the morning line

In chats set to **Read**, the bot writes down when a parent says a child is absent, late or coming
after all. Between 7:00 and noon it posts one line in its chat with who is absent or late today.
Ask the bot for the list, or tell it a record yourself. A conversation in which the bot read a chat
or the records cannot save memory or set schedules; say what to remember in your own message.
