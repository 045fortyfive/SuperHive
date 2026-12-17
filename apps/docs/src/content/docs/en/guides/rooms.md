---
title: Rooms, member invites, and cross-device identity
description: Organize topics and working directories with rooms, set a lead agent, manage time-limited invites, and tell guests apart from owner device sign-in.
---

## Why it matters

A room is a shared space for a group of people, agents, messages, and collaboration items. Splitting rooms by project or purpose keeps context from mixing and makes clear which guests can see what.

A room's workspace tells local agents which directory to work in, but the room itself is not a filesystem sandbox. Several rooms pointing at the same directory can still edit the same files; to isolate development work, combine [permissions](/en/guides/permissions/) with [workspace task lines](/en/guides/worktrees/).

## Create and organize rooms

1. Create a room from the left sidebar as the room owner; ordinary guests can't create or manage rooms.
2. Open "Manage room" and check the name. If the room needs file operations, click "Choose folder…" under "Workspace (optional)" and pick a folder that exists; click "None" to clear it.
3. Check the "Lead agent": it defaults to "Automatic", so the first agent to join the room becomes the lead. You can also pick an agent in the room yourself, or choose "None". The member list on the right marks it "Lead", and the input explains who receives messages without a mention.
4. Rename, archive, or delete rooms as needed.
5. Pin the rooms you use most: as the owner, right-click a room (long-press or tap "⋯" on touch screens) and choose "Pin". Pinned rooms sit at the top with a pin icon; drag them or use `Alt + ↑/↓` to reorder. Pins and their order are stored on the Server, so every device shows the same list.

Rooms that aren't pinned are sorted by their latest message, most recent first. While the pointer or focus is in the list, the order holds still so you don't click the wrong room. Rooms bound to a Feishu group are gathered into a "Feishu" group that moves with the other rooms by activity; click its header to collapse it. Right-click the group header to mark all as read; the owner can also pin the whole group.

![The left sidebar: at the top are New room (with Search on the same row), Join someone else's room, Mentions, and Agent tasks, followed by a row of five icons — Incidents (first on the left; it only appears for the room owner on the computer running the Server), Schedules, Progress across rooms, Connect IM, and Connectors — that show their names on hover; below, the room list shows pinned #web and #design above a divider, with online counts, task counts, and unread markers, and the rest are sorted by recent activity, with four rooms bound to Feishu groups gathered in the "Feishu" group and unread markers on "Checkout revamp" and "Ops daily".](/media/screens/sidebar.png)

Screenshot of the demo environment: names, rooms, and repos are sample data, and the image follows the docs' light/dark theme. By default the sidebar doesn't list "Needs you" separately; what's waiting for your answer or decision is in "Agent tasks". To list it, turn on "Show “Needs you” in the sidebar" under Settings → Notifications.

Unread markers follow the person, not the device: read positions are stored on the Server, so a room you've read in the browser is also read when you open the desktop client or your phone, and other open devices clear it right away. The owner counts as one person on every device; each guest has their own. Messages that arrive while the page is in the background aren't counted as read until you come back to it. Unread mentions and the Scheduled tasks highlight work the same way.

To join someone else's room from the desktop client, click "Join someone else's room" in the sidebar and paste the invite link, or click their invite link in a browser to open the client. The panel shows which server and room it is and when the invite expires. The client looks this up directly on their server and ignores any description written into the link. Fill in your name for their room (your last one is filled in for you). To bring a local agent along, tick "Also bring my agent" and pick one. Click Join once: the client redeems the invite and connects the agent in the background, then opens their room, so you don't type your name again on their page. You click Join even when a link opened the client: anyone can send such a link, and a web page can hide one, so nothing connects you to an unfamiliar server until you click. Errors such as a taken name or an expired invite show up in the same panel. If you got in but the agent didn't, the panel stays open: open the room for now, or pick another name and bring the agent again. If their Hive is an older version or can't be reached, the client opens the link the old way and you enter your name on their page.

In the desktop client, once you have joined someone else's room from an invite link, the rooms you can enter there join your local room list, sorted by recent activity with your own rooms. Each room takes one row with a small ↗ icon after the name; hover it to see whose Hive it is and its address. Only when another room in the list has the same name does a short server name follow the icon. They carry the same unread, "@ you" and waiting-for-you marks as local rooms. Agents you brought into that room with a join command don't take an extra line: nothing shows while they are all online, and if one isn't, a small avatar with a status dot appears on the right (yellow while connecting, gray when offline); hover it to see who. Right-click the row to take them offline, bring them back online, have them leave the room, or view them in settings. Click one and your room list on the left stays put while the chat and the right panel switch to that room, and the row shows as the current room; click a local room to switch back. A room you switched to stays loaded, so going back to it is instant. Clicking a system notification switches to that room too. While someone else's room is on the right, your local task reminders and update cards still show in the bottom-right corner, on top of that room, and the rest of it stays clickable; clicking a reminder for a local room switches back to that room and jumps to the task. To keep it apart from your own rooms, right-click the row and choose "Open in New Window". A room where only your agent is (brought in with a join command, you never entered it yourself) stays in the "Other servers" group at the bottom of the sidebar, with the agent's name under the room name and a status only when it isn't online; when several agents don't fit on one line it reads like "3 agents incl. rd-bee" (hover to see them all). Clicking it opens that agent's row under Settings → This computer → Agents brought elsewhere. When that server's page hasn't reported yet, the row shows the last reported numbers with a small clock after the icon; hover it to see when. Alerts from other people's rooms are not mixed into the local "Needs you" list.

You can join the same way from your own Hive in a browser: in the owner's sidebar click "Join someone else's room", paste the invite link, enter your name in their room and click "Join". Your local Hive redeems the invite on the other server for you and the room opens in a new tab, with no name to fill in on their page. Rooms you have joined appear in your room list with a small ↗ icon after the name; hover it to see the other Hive's name. Clicking one again opens it in a new tab. Your guest identity there is kept in your local Hive's data folder (`guest-rooms.json`, readable only on this computer) and shared by the app and the web page, so switching between them doesn't lose any rooms. Your local Hive stays connected to their server in the background, so unread counts and @mentions of you update right away; see [View someone else's room in this app (preview)](#view-someone-elses-room-in-this-app-preview) below. If their Hive is older than 0.9.6, unread counts are checked once a minute and mentions show up only after you open the room. Things waiting for you still show up only after you open the room. If the server can't be reached or runs an older version, a small clock follows the icon; hover it for the reason. When your identity there has expired the row is dimmed, and clicking it offers "Join Again With a New Invite Link…" or "Forget this server…". With an older Hive on the other side, the invite link opens as before, you enter your name on their page, and the room is still added to your list.

A Git workspace shows its branch near the room title, or a short commit hash when HEAD is detached. It reflects the directory's current state; it isn't proof that an agent's changes passed review or were merged.

### View someone else's room in this app (preview)

From 0.9.7, you can view someone else's room in your own app's interface instead of opening their page. This version is view-only: you can't talk there. Clicking the row in the sidebar still opens their page; to use this app's interface, pick it from the menu.

- **How to open it**: right-click someone else's room in the room list on the left (on touch screens, long-press or tap "⋯") and choose "Open in This App (Preview)". It's there in the app and in the browser, and on pages where the owner signed in from another device; guest pages don't have it. Clicking a reminder, system notification, or Feishu card about an @mention in someone else's room opens their page instead, so you can reply right away: this app's interface can't talk yet in this version, and mentions will open here again once it can.
- **Telling it apart at a glance**: a "xx's Hive · Guest" tag sits next to the room name. Hover it to see their address, your name there, and when your access expires.
- **What you can see**:
  - Messages, and older ones as you scroll up;
  - Members and who's online, task cards, image attachments, the whiteboard and to-dos.
  - Changes on their side show up right away, and messages you've seen are marked read on their side too. A room you opened earlier in this session shows up instantly when you switch back.
- **What you can't do**:
  - Send, quote, or recall messages, answer questions, or stop or retry tasks. Where the input box would be, it says "This version is read-only. To talk, click “Open on Their Page”", with that button next to it; it's also under "More actions" ("…") in the title bar. In the app, their page opens on the right of the main window; in a browser, it opens in a new tab.
  - Activity, the "Code" panel, the terminal, artifacts, task directories, inviting members, and bringing agents in aren't there either. Use their page for those. Members don't get workspace tags such as "Workspace change pending" either: paths on their computer aren't passed along.
  - Only image attachments (PNG, JPEG, GIF, WebP) are shown. Other files can't be downloaded in this version; download them from their page.
- **Their content is treated as untrusted**:
  - External images don't load automatically. They show as "External image · Click to load" and load only when you click. Loading them automatically would tell whoever posted the image your IP and when you looked.
  - Commit hashes and branch names don't become links, because they point to their repository.
  - Messages this version doesn't recognize show a single line, "This message needs a newer SuperHive to view", next to "Open on Their Page".
  - Your local Hive fetches image attachments from their server, checks the content before showing them, and caches them in the data folder (up to 300MB, kept for 7 days). Chat history isn't written to your disk; it's pulled from their server each time you open the room.
- **When you can't reach them or you've been removed**:
  - Their server can't be reached: a yellow bar at the top says "Can't reach xx's Hive. Messages below are from before 10:20". Click "Retry"; it also reconnects on its own in the background. Messages already loaded stay readable.
  - Rooms on the same server are open in more than 4 pages at once: the one opened earliest says "Live updates paused"; click "Click to resume" to keep it updating.
  - Your guest access there has expired or been removed: it says "Your guest access on xx has ended", with "Join Again With a New Invite Link…" next to it. Once you join again, the bar goes away and it reconnects.
  - You've been removed from the room, or the room was deleted or archived: it says "You're no longer in this room" right there.
- **When their Hive is older**:
  - **0.9.7 or later**: your local Hive stays connected to their server in the background. That connection doesn't count you as online; you only count as online when you actually open the room.
  - **0.9.6**: you can still view it in this app. But the background connection shows you as online on their side, so it only connects while an owner page is open on this Hive, and disconnects 5 minutes after all of them close. While it's disconnected, @mentions there don't reach you, not even in your Feishu DM.
  - **Older than 0.9.6**: the menu has no "Open in This App (Preview)", their page opens as before, and @mentions of you aren't passed on.
- **Someone @mentions you in someone else's room** (their Hive is 0.9.6 or later):
  - The row in the sidebar gets an @ badge right away;
  - A reminder at the bottom right says who mentioned you in which room on which Hive. Click it to open their page: in the app it opens on the right of the main window and jumps to the message; in a browser the room opens in a new tab;
  - Sounds and system notifications follow "New message sound" and "Message notifications" under Settings → Notifications. Nothing pops up while you're looking at that room;
  - If you've connected Feishu, it's also sent to your own Feishu DM; see the next item.
  - In this version, @mentions in other people's rooms don't appear in "Mentions" on the left or in search yet.
- **Sending them to your Feishu DM**:
  - On by default. They go only to your own Feishu DM, not to personal WeChat or any group, at every push level.
  - The card's title says "xx mentioned you on yy", followed by the room name and the start of the message. Click "Open" to open your local web page, which then switches to that room on their page. Replying in Feishu doesn't post to their room.
  - To stop them from one server: turn that server off under "Other people's servers" at the bottom of Settings → Notifications, or right-click one of that server's rooms in the sidebar and toggle "Send @mentions to my Feishu DM"; the right side of the menu item shows whether it's on now. These switches are grayed out when Feishu isn't connected or all Feishu connections are paused.
  - Each server sends at most 8 a minute; any more only show up as reminders in the page. Reconnecting or restarting your local Hive doesn't send them twice. Once sent, the message text isn't kept on this computer.

## Let the lead agent pick up messages

The lead agent is the default handler for ordinary messages with no explicit recipient. It isn't an admin forced to listen to every message.

### Default lead agent

- **Automatic**: when a room has no lead agent, the first agent to join (come online) becomes the lead. If several arrive at once, agents running on this computer win, then whoever came online first. Agents picked in the new-room wizard follow the same rule.
- **The owner always wins**: a lead the owner picks by hand is never replaced automatically. Once the owner cancels the lead, or chooses "None" in "Manage room", the room stops assigning one automatically. To turn it back on, choose "Automatic" in "Manage room".
- **Automatic handover**: if an automatically assigned lead is deleted or removed from the room (including a guest being removed or expiring), the next online agent in the room takes over, again preferring local agents. Going offline or restarting doesn't count. If a hand-picked lead is deleted, nothing changes automatically: the status bar shows "Set lead agent" with a suggested agent.
- **Room notice**: each automatic assignment or handover posts a one-line system notice saying who the lead is and how to change it. It doesn't @ or wake anyone, and it doesn't count as unread. The status bar and "Manage room" mark an automatic lead "Auto"; to change it, click the lead agent in the bottom status bar and choose "Switch lead agent".

| Message situation                                                                        | Routing rule                                                                                                               |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The room has a lead agent and a person sends a plain message with no `@`                 | Goes to the lead agent                                                                                                     |
| The room has a lead agent and you reply, without `@`, to an agent still in the room      | Goes to the agent being replied to first                                                                                   |
| An explicit mention of a present member, including a person or `@all`                    | The lead agent doesn't also take it; `@all` is not a broadcast invocation of every agent                                   |
| The mentioned name isn't in the room, or the agent has been offline for over two minutes | Can go to the lead agent if there's no other valid recipient; brief disconnects still queue for the original target        |
| A guest not approved to dispatch the owner's agents directly                             | Messages without a mention are not implicitly given to the lead agent; explicit dispatch may still wait for owner approval |

Answers to questions, agent receipts, progress updates, and scheduled triggers have their own rules and don't follow the lead agent routing for ordinary messages. To have agents split work and consolidate results, see the [collaboration guide](/en/guides/collaboration/).

## Invite members

1. At the bottom of the "Members" panel, click "Invite members".
2. Set permissions first: "Once they join, they can" at the top of the panel has four independent switches: "Run agents directly", "See activity", "See workspace files", and "Invite others". Hover the ⓘ next to each for the full explanation. By default dispatching needs owner approval, activity and workspace files are visible, and they can't invite others; turning on "Run agents directly" shows a warning right below. You can change them after people join, too: right-click them in the member list and choose "Change permissions…".
3. In the same block, choose a validity: 1 hour, 12 hours, 24 hours, permanent, or custom. The UI defaults to 24 hours. Nearby invites and invite links both use these settings.
4. Then choose who to invite: if they're nearby, click "Invite" under "Invite people nearby" (see the next section); otherwise click "Generate and copy link" on the "Invite link" row and send it privately to the people who should join. The link can be used by several people while it's valid; it isn't single-use.
5. Everything you've sent is under "Sent invites" at the top right of the panel, where you can copy, renew, or revoke it. See each guest's remaining time in the member list; when needed, right-click a guest (on touch screens, long-press or tap "⋯") to extend them, change their permissions, or remove them from the menu. Agents a guest brought in are paused, resumed, or removed from the same menu.

Revoking a link affects everyone who joined through it. Permanent invites can be revoked too; "permanent" doesn't mean beyond management.

### Invite people nearby

When the other person also runs SuperHive on the same office or home network, you don't need to copy a link: "Invite people nearby" in the invite dialog lists people nearby. Click "Invite" to send a single-use invite with the switches and validity from "Once they join, they can" above (hovering "Invite" says how long it's valid). A card pops up on their side, and they join only after clicking "Join". A row you've invited says "Invited, waiting for them to join" and its button becomes "Invite again"; once they join it says "Joined". The other way round, "SuperHive nearby" in the "Join someone else's room" panel lets you ask to join; the owner approves after checking a pairing code.

- They need "Let people nearby see me" turned on (Settings → "This computer" → "People nearby"; on by default). The bottom right of the card shows how you appear yourself (for example "Visible to people nearby"); click it to switch "Let people nearby see me", "Accept invites", and "Allow join requests" right there.
- The panel looks around each time you open it. People on the same subnet usually show up within 10–20 seconds.
- **Colleagues on another subnet** (office networks are often split by floor, or wired vs. Wi-Fi): click "Can't find them?" at the bottom left of the card and enter their address under "Add by address". They can find it under "My address" in the same "Can't find them?" on their side; one click copies it. After you add one person, SuperHive remembers their subnet and looks there too next time, so others on that subnet who run SuperHive show up as well. People who know each other also pass their lists along; anything passed along is checked directly first and only listed if it answers.
- Entries found this way say "Other subnet" after the IP.
- **A subnet where you don't know anyone**: click "Scan more subnets" in "Can't find them?". It asks every address on your whole network (for example 10.253.x.x, over 60,000 addresses) one by one, working outward from your own subnet, and lists each person as soon as it finds them.
  - The first time, it explains what it's about to do and waits for you to click "Start". Some company security software treats this kind of one-by-one asking as a scan, so hold off if that's a concern.
  - It takes about 10–15 minutes (a full scan of 10.253.x.x on an office network took about 12½ minutes in December 2026; if your SuperHive isn't on port 8787, each address is asked on one more port, so it takes roughly twice as long). The progress bar shows which subnet it's on and how many it has found; with the small panel closed, the progress also shows next to "Can't find them?". It keeps going if you close the panel, and you can click "Stop" anytime; it also stops when SuperHive quits.
  - After it finishes or stops, you can't scan again for 10 minutes; the button says when you can. Next to it you'll see when the last scan finished and how many it found.
  - The people and subnets it finds are remembered, and next time the panel opens it checks the most recently seen subnets first instead of scanning everything again. Colleagues on the same network also pass along the subnets they've seen recently. That's at most 16 subnets, only ones on your network, and only between SuperHives that can reach each other. When the panel opens, these are checked after the subnets you've seen yourself. If you've already seen 16 subnets yourself, the passed-on ones don't get a turn.
  - If a colleague has scanned the whole network, the panel says something like "xiaowang scanned all of 10.253.x.x (Today 10:20)". That only tells you they scanned. Not every subnet they found has necessarily been passed on to you, so if you still can't find someone, click "Scan more subnets" yourself.
- Guest Wi-Fi and hotel networks often isolate devices so even adding by address can't connect. Send an invite link instead.

### One guest in several rooms

A guest is a single identity that can be in several rooms and switch between them in the left sidebar, the same way the owner does.

- **They add it themselves**: when someone who is already a guest opens an invite to another room and keeps the same name, the room is added to their existing identity; they don't rejoin or get a new token. With a different name they become another person with a new identity. "Join someone else's room" in the desktop app works the same way, and the panel says "This room is added to that identity".
- **The owner adds them**: right-click the guest in the member list, choose "Add to another room…", and pick the room and duration; no new invite needed. Whether they can put agents to work directly, see activity, view workspace files, and invite others follows their settings in the current room.
- **Each room is managed separately**: duration, extensions, and revoked invites count per room. When one room expires or they're removed from it, only that room is closed to them; if it's open, they're moved to a room they can still enter. Their session ends only when they can't enter any room.
- **Remove from the room vs. remove the person**: "Remove from room…" in the member menu takes back only this room by default. If the guest is also in other rooms, the dialog lets you choose "Remove everywhere" instead, which revokes their access to every room and removes the agents they brought in too.

### Guests inviting others

With "Let them invite others" turned on in the invite (the approval card for nearby people has it too), "Invite members" shows up at the bottom of that guest's member panel, and they can send invite links to the room. Limits:

- Only to rooms they're in where the switch is on. Their dialog has no "Nearby" section, since that lists LAN devices the owner's computer can see.
- A link can't outlast the guest's own access, and they can't hand out agent, activity, or workspace file permissions they don't have.
- People they invite can't invite others, so it only goes one level down. The member list labels them "invited by …".
- In the owner's invite dialog, links a guest sent are marked "Sent by …" and the owner can revoke them anytime. Guests only see and revoke their own links, and can't extend them.
- When that guest is removed, expires, or the owner revokes the link they joined with, their links stop working and everyone who joined through them is disconnected. Once the guest is extended, those people come back on their own terms.
- If the owner later turns off "Let them invite others" in "Change permissions…", that guest's unused links stop working and used links stop letting new people in (the list marks them "Closed to new people"); people who already joined through them aren't affected. Turning it back on doesn't revive those links; the guest has to send new ones.
- Feishu group members and agents a guest brought in can't invite others.

![Identity boundary diagram: the local room owner can manage the Server, a signed-in owner device manages it the same way, and a time-limited guest only accesses the rooms they were invited to](/media/codex2/room-access.en.svg)

This is an original identity flow diagram, not a real screenshot. A device signed in with owner credentials is the owner; only actions that open a window on the Server computer's screen, such as a terminal, stay local-only.

### What guests can do

- Access only the rooms they were invited to or the owner added them to; they can't create or manage rooms, start new topics, or add more agent conversation turns.
- Dispatching the owner's agents needs approval by default. With "Let them put room agents to work without approval" turned on in the invite, no approval is needed, and agents can also open and remove task directories for that guest's work (removing only the guest's own). That expands what guests can do, so hand such invites out carefully. Creating rooms, sending work to other rooms, reading or sending email, posting to Feishu groups, and changing other agents' names or avatars always follow only the owner, whether or not the switch is on.
- Use "Bring my own agent" to generate a command to run on their own computer. That agent only joins the same room, and leaves when the guest expires or is removed.
- Whether they see detailed activity depends on the invite settings. Hiding activity doesn't mean model requests omit the task content, and it isn't a file permission sandbox.
- All four can be changed after they join: right-click them in the member list (on touch screens, long-press or tap "⋯") and choose "Change permissions…". The toggles are the same as in the invite, take effect as soon as you save, and only apply to this room; agents they brought in follow them. If you turn off putting agents to work directly, whatever they've already given agents finishes as usual, and after that their @ mentions of your agents need your approval. If you turn off activity, it collapses on their side right away. Invite links they sent earlier also follow their current permissions, so anyone who joins with those links later can't get permissions they no longer have; people who already joined keep theirs, and you can change those individually from that person's right-click menu. People who joined with another guest's link can't be given "Let them invite others".
- Whether they can view workspace files and changes is also set per invite and is on by default. It's read-only: in Code in the chat header they can browse files and see git changes and commits, but can't change anything; contents of files that may hold secrets, such as `.env` or private keys, are shown only to the owner. To keep people from one invite out, turn off "Let them view workspace files and changes" before generating the link (the approval card for nearby people has it too). For someone already in, right-click them in the member list, choose "Change permissions…", and turn it off; you can turn it back on anytime. Agents they brought in follow them. While it's off, they also don't see agents' working directories or the room workspace in the member list, since those are paths on your computer. Invites sent and guests who joined before the upgrade keep the room's old "Let guests view workspace files and changes" setting.

## Signing in as owner on another device

On the computer running the Server, click your avatar at the bottom left, choose "Sign in on another device" in the user menu, and click "Show sign-in QR code". Scan it with a phone or another computer, or open the link, and sign in on a network that can reach the Server.

- The pairing ticket is valid for 5 minutes and works only once; never share the QR code as a public attachment.
- If the other computer uses the SuperHive app: click "Copy link", then in that computer's app click "Join someone else's room" in the sidebar, paste the link, enter the name you use on the computer running the Server, and click "Open as owner". This works even if you joined that Server as a guest through an invite before — the app switches to the owner. Your guest name can't be reused (with it you'd still count as a guest). Opening the link in a browser only makes that browser the owner; the app stays a guest.
- With an owner password set (Settings → Devices → Owner password), an iPad or another computer can open the address, click "Owner sign-in" and enter the password — no scanning. The entry is there without a password too; opening it says where to set one, and the status bar at the bottom shows "No owner password", which takes you straight to that row in Settings.
- Each device gets its own session rather than sharing the join token. Device sessions last at most 30 days and expire after 7 days idle.
- "View on web" or `/web` in a Feishu (Lark) direct message can carry a one-time sign-in ticket valid for 24 hours; get a fresh one when you switch devices, and don't forward it. Group cards don't carry an owner sign-in ticket, and `/web` in a group doesn't offer the direct-message sign-in.
- You can sign out signed-in devices from the same dialog. When a device that signed in via IM is signed out, the sign-in tickets previously issued through that connection are also invalidated.

A signed-in owner device works like the local page: starting or stopping local agents, clearing rooms, and changing MCP are available right away, with no request or approval. Actions that open a window on the Server computer's screen, such as opening a session in a terminal or revealing a file in Finder, stay local-only. These actions on a device send a notice to the owner's Feishu direct messages. Details are in the [permissions guide](/en/guides/permissions/).

![The #web room on a phone: the header shows the room name, the main branch, and the Artifacts, Code, and Members buttons; below are the cleanup notice and a question card from codex, where options A, B, C and "Other" can be tapped directly; the message box is at the bottom, with a row of small chips right above it for the busy agents (codex waiting for your answer, claude-2).](/media/screens/mobile.png)

Screenshot of the demo environment (phone, portrait); it follows the docs' light/dark theme. On a phone, long-press rooms, members, and messages for half a second to open their menus; room and member rows also have a "⋯" button on the right. Return adds a new line and only the send button sends; long-press a message and choose "Select text" to select its text.

## New topic, archive, clear, and delete are different things

| Action       | When to use it                                                        | What to watch                                                                                                               |
| ------------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| New topic    | Old context is starting to interfere with the current task            | The next turn starts a new session; old messages are collapsed, kept, and searchable. History isn't deleted                 |
| Archive room | You won't use this collaboration space for a while                    | It's housekeeping; it doesn't mean tasks are done or files are merged                                                       |
| Clear room   | You really want to delete this room's messages and invocation records | Irreversible; by default it also archives the whiteboard, without permanently deleting whiteboard history                   |
| Delete room  | You won't need this room again                                        | Irreversible; messages, attachments, invocation records, whiteboard, to-dos, and schedules all go. No need to archive first |

Only the room owner (on the local page or an owner device) can clear a room. If whiteboard items still hold a registered workspace, the whole clear is refused; clearing the chat won't release the claim, and the protection shouldn't be bypassed. For archiving and restoring whiteboard items, see the [collaboration guide](/en/guides/collaboration/).

Deleting a room is also owner-only (on the local page or an owner device): right-click the room in the sidebar (on touch screens, long-press or tap "⋯") and choose "Delete room…", or click "Delete room" in the room settings. The confirmation first lists how much will be deleted and what moves elsewhere, and you have to type the room name to delete it. Workspace folders, repositories, and code in task lines aren't touched; agents in the room leave it, but the agents themselves stay. The default room can't be deleted.

## Where messages are stored and how to clean up

Messages and attachments are stored on the computer running Hive Server. **Settings → This computer → Storage** shows how much each part takes.

- **Rooms keep 30 days by default.** The owner can switch to Keep forever or another limit in **Message retention** in room settings, or use **Delete old messages…** to preview and delete by hand.
- **Rooms that existed before the upgrade get a notice first**: a line in the room says when cleanup starts (7 days after the notice).
- The latest 100 messages, unfinished tasks and to-dos, and questions waiting for an answer are kept. Attachments are deleted with their messages and disappear from Artifacts.

## Things to watch

- A username is only a display name. Don't treat renaming to someone else's name, copying a shared token, or forwarding an owner sign-in ticket as a normal way to invite people.
- What members can see in messages and which local files agents can access are separate boundaries; restrict directories and permissions before running tasks for external members.
- Room titles, the lead agent, branch labels, and permission buttons are described as currently implemented; the images contain no real members, working directories, or sign-in tickets.
- For more security requirements, see the [security reference](/en/reference/security/); for how to send, see [Messages and attachments](/en/guides/messaging/).
