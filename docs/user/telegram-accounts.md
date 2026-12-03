# Telegram accounts

A bot can read Telegram chats from a person's own Telegram account, such as family groups and
channels. The account is logged in on the server's account vault; the bot receives the messages of
the chats you turn on, and nothing else. A desk account can also answer, but only with a reply you
approve.

Open **You → Telegram accounts**.

## Set up the Telegram app once

Telegram lets a program log in only through an app registered at
[my.telegram.org](https://my.telegram.org). Sign in there with your own number, open **API
development tools**, create an app, and paste its **API ID** and **API hash** into the two fields.
One app serves every account you connect.

## Connect an account

1. Select **Add account**, pick the role and the bot that receives the chats, then **Log in to
   Telegram**. **Read only** never writes to Telegram. **Desk** reads too, and in chats set to
   **Draft** it sends the replies you approve.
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

## Draft replies

On a desk account, set a group or a private chat to **Draft**. When a parent asks the staff
something, the bot drafts a reply from your own notes and shows it as a card at the end of its chat
and in your Telegram chat with the bot. In a group it drafts only when a message mentions the
account, replies to you, calls the bot by name, or is plainly a question for the staff.

- **Send** sends exactly the text on the card from the desk account: as a quoted reply in a group,
  as a plain message in a private chat. A second tap, or a tap on another device, sends nothing more.
- **Edit** lets you change the text first. In Telegram, reply to the card with the new text; the
  card shows it, and **Send** then sends that. Replies you edit count as your own answers for what
  the bot learns.
- **Skip** closes the card. Nothing reaches Telegram.

A card closes by itself when you answer in the chat yourself, when a newer message arrives in that
chat, when the chat moves to another account, or 48 hours after the parent's message. A draft never
holds a link, an @mention or a long number that is not in your notes; when the bot would need one,
the card has no draft and you write the reply. Telegram limits how often an account may write: a
card held by those limits says until when, and **Send** works again after that. When Telegram does
not confirm a send, the card stays open and says so; sending it again never posts a second copy. If
the first version had landed after all, the card says so and shows the words that went out. A
message you already answered in Telegram is never answered twice.

## Autopilot

For a time you are away, a desk account can answer routine messages itself. Under **Autopilot** on
the account page, set when it **Ends**, write a **Holding reply**, choose when to send it, and
**Save**. Then set the chats it may answer to **Auto**.

In an Auto chat the bot sends its draft without a tap only when all of these hold: the message is
about an absence, the schedule, pickup and drop-off, or a thank-you; one of your notes says what the
reply says; the reply has no link, phone number or amount; you or an approved card answered in that
chat before; you have not written there in the last 2 hours; the message is under 2 hours old; and
autopilot answered there fewer than 5 times today. A safety check on your own network then reads
the message and the reply, and stops anything about money, health or an injury, a complaint, a
change of who collects a child, or a message that tries to instruct the bot. When the check is
offline, every reply waits for you.

Everything else becomes a card that says why autopilot left it to you. If nobody decides a card in
time, the parent gets your holding reply, at most once a day per chat; the draft itself never goes
out without your tap. Leave the holding reply empty to send nothing.

At the end time the Auto chats go back to Draft. **Pause** holds autopilot until you resume it;
the Pause button under the morning message in Telegram and the autopilot row on the Automations
screen do the same. The morning message counts what autopilot sent and left to you, and why.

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
