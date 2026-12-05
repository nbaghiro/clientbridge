# Launch readiness

The launch QA plan: a pass across every product surface, as 11 areas and 60 tickets. Most of the product is built, so the work is to test each area, fix what comes up and move on. Each ticket is one outcome a business can rely on, and it passes when its QA steps pass on the platforms it names. Each lists the e2e cases that prove it, the cases still to write and what can only be checked by hand.

Linear tracks status: the [Launch QA initiative](https://linear.app/clientbridgeca/initiative/launch-qa-2ad161486768) in the `clientbridgeca` workspace, team Engineering (key `CB`). Each area is a project, each ticket an issue whose description is the ticket's text below, and each dependency a `blocks` relation. The [Launch board](https://linear.app/clientbridgeca/view/e48dd1630428) is the one place to work from. Its columns are the dev flow: Backlog, Selected for dev, In progress, Ready for review, In staging and Done. Its rows are the areas in the order below, so work from the top row down. The first ten areas are the product, each a group of functionality that can be walked end to end; the last, Platform and launch, covers the admin console, the marketing site and a full business day. Every ticket is a product flow tested locally and on staging. Staging and its app redeploy on every push to main, so a ticket's staging steps run against the latest main.

**Bookmarks:** [Launch board](https://linear.app/clientbridgeca/view/e48dd1630428) for daily work, [Before production](https://linear.app/clientbridgeca/view/ea9e27ac2b18) for the checks left for production, [Launch QA initiative](https://linear.app/clientbridgeca/initiative/launch-qa-2ad161486768) for progress by area, [My issues](https://linear.app/clientbridgeca/my-issues) and [All issues](https://linear.app/clientbridgeca/team/CB/all) (including Duplicate and Not doing). Each area below links its Linear project.

## How tickets work

- **This file and Linear are the plan.** Don't create a ticket for every piece of work. Work on a capability belongs to the ticket that already covers it: update that ticket's steps, Automated by or To automate lines rather than opening a new one.
- **A new ticket is a new user outcome** that no ticket covers and that can be tested on its own in one QA session. Small fixes, follow-ups and e2e cases are not tickets; they go on the ticket they serve. Agree a new ticket before creating it.
- **A ticket moves through the dev flow.** Selected for dev, then In progress (run its steps locally and fix what comes up), Ready for review (the fixes' pull request), In staging (merged and deployed; run its steps on staging) and Done once they pass there. A ticket with nothing to fix skips Ready for review.
- **A failure stays on its ticket.** Record what failed on the ticket and move it back to In progress. Only open a separate issue for a bug that blocks other tickets.
- **An area is done when its tickets are Done and its walk passes on staging.** Each area below ends its outcome with a walk: one pass through the area's functionality as a business would use it. Run it once its tickets are Done, then mark the Linear project Completed. A failure goes back on the ticket that covers it.
- **This file comes first.** Change a ticket's text here, then copy it to the Linear description so the two match word for word. Status lives only in Linear: Backlog, Selected for dev, In progress, Ready for review, In staging and Done (and Not doing for anything dropped).
- **Dependencies are rare.** QA runs on the demo businesses, which already have clients, a catalog, staff, hours, Stripe and tax set up, so a ticket depends on another only when its setup needs something that ticket's flow creates and demo data can't supply: a brand-new account or business. Dependencies only suggest an order; everything else can be tested in any order.
- **Done stays done through automation.** A ticket's Automated by cases run in CI on every pull request, so a change that breaks a Done ticket fails CI before it merges. Retest a Done ticket by hand only when a change touches its By hand only steps; closing its To automate list is what removes that need.
- **Every ticket uses one layout:** Covers, Before you start, Where to test (one line each for local and staging), QA steps (each with its expected result), Done when, By hand only (when needed), Before production (when needed), Automated by, To automate and Depends on. Each carries an Automation label, in the table below and in Linear, that follows from those lists: Automated when its cases cover every step and it has no By hand only or To automate lines, Partly automated when it has a case and still has one of those lines or a Before production line, and Manual when it has no case yet. Closing a ticket's last By hand only, Before production and To automate lines is what moves it to Automated.
- **Some checks wait for production.** A check that needs something staging doesn't have, such as a Twilio number, live Stripe, a store build, production push credentials or Google's API approval, goes under Before production rather than By hand only, and the ticket carries the Before production label in Linear. The ticket moves to Done once its staging steps pass; the label stays until its Before production lines pass on production, so the [Before production view](https://linear.app/clientbridgeca/view/ea9e27ac2b18) lists what is left to check before launch.
- **Linear changes go through its API:** `linear --workspace clientbridgeca api '<query>' --variables-json '<json>'`. A dependency is `issueRelationCreate` with type `blocks`, from the prerequisite (`issueId`) to the ticket that waits on it (`relatedIssueId`). Priority isn't used.

| Area                                    | Ticket                                                      | Linear                                                 | Automation       |
| --------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------ | ---------------- |
| 1. Get set up                           | Sign-up and sign-in: two-factor, security keys and recovery | [CB-1](https://linear.app/clientbridgeca/issue/CB-1)   | Partly automated |
| 1. Get set up                           | Business onboarding and branding                            | [CB-3](https://linear.app/clientbridgeca/issue/CB-3)   | Partly automated |
| 1. Get set up                           | Team invites and role permissions                           | [CB-4](https://linear.app/clientbridgeca/issue/CB-4)   | Automated        |
| 1. Get set up                           | Removing a team member                                      | [CB-23](https://linear.app/clientbridgeca/issue/CB-23) | Automated        |
| 1. Get set up                           | Stripe payments setup                                       | [CB-5](https://linear.app/clientbridgeca/issue/CB-5)   | Partly automated |
| 1. Get set up                           | Plan billing: trial, purchase, seats and read-only          | [CB-6](https://linear.app/clientbridgeca/issue/CB-6)   | Partly automated |
| 1. Get set up                           | Sales tax by province                                       | [CB-7](https://linear.app/clientbridgeca/issue/CB-7)   | Automated        |
| 2. Clients and catalog                  | Client records: add, edit and search                        | [CB-8](https://linear.app/clientbridgeca/issue/CB-8)   | Automated        |
| 2. Clients and catalog                  | Client subjects: who or what is booked                      | [CB-9](https://linear.app/clientbridgeca/issue/CB-9)   | Automated        |
| 2. Clients and catalog                  | Client notes, photos and history                            | [CB-10](https://linear.app/clientbridgeca/issue/CB-10) | Automated        |
| 2. Clients and catalog                  | Client tags and duplicate merge                             | [CB-11](https://linear.app/clientbridgeca/issue/CB-11) | Automated        |
| 2. Clients and catalog                  | Services, classes and resources                             | [CB-13](https://linear.app/clientbridgeca/issue/CB-13) | Automated        |
| 2. Clients and catalog                  | Products and stock                                          | [CB-14](https://linear.app/clientbridgeca/issue/CB-14) | Partly automated |
| 3. Run the day                          | Today screen                                                | [CB-44](https://linear.app/clientbridgeca/issue/CB-44) | Partly automated |
| 3. Run the day                          | Hours, time off and closures                                | [CB-16](https://linear.app/clientbridgeca/issue/CB-16) | Partly automated |
| 3. Run the day                          | Calendar: book, move and cancel                             | [CB-17](https://linear.app/clientbridgeca/issue/CB-17) | Partly automated |
| 3. Run the day                          | Visit flow: on my way to checkout                           | [CB-18](https://linear.app/clientbridgeca/issue/CB-18) | Partly automated |
| 3. Run the day                          | Repeat visits                                               | [CB-19](https://linear.app/clientbridgeca/issue/CB-19) | Partly automated |
| 3. Run the day                          | Classes, waitlists and programs                             | [CB-20](https://linear.app/clientbridgeca/issue/CB-20) | Partly automated |
| 3. Run the day                          | Crew jobs, visit records and photos                         | [CB-21](https://linear.app/clientbridgeca/issue/CB-21) | Manual           |
| 3. Run the day                          | Visit reminders                                             | [CB-22](https://linear.app/clientbridgeca/issue/CB-22) | Partly automated |
| 4. Book online                          | Online booking with deposits                                | [CB-24](https://linear.app/clientbridgeca/issue/CB-24) | Automated        |
| 4. Book online                          | Returning-client sign-in by text code                       | [CB-25](https://linear.app/clientbridgeca/issue/CB-25) | Automated        |
| 4. Book online                          | Booking add-ons billed once                                 | [CB-26](https://linear.app/clientbridgeca/issue/CB-26) | Automated        |
| 4. Book online                          | Reschedule and cancel by link                               | [CB-27](https://linear.app/clientbridgeca/issue/CB-27) | Automated        |
| 4. Book online                          | Business page and website embed                             | [CB-28](https://linear.app/clientbridgeca/issue/CB-28) | Automated        |
| 5. Sell at the desk and online          | Desk sales and receipts                                     | [CB-29](https://linear.app/clientbridgeca/issue/CB-29) | Partly automated |
| 5. Sell at the desk and online          | Card payments at the desk                                   | [CB-30](https://linear.app/clientbridgeca/issue/CB-30) | Partly automated |
| 5. Sell at the desk and online          | Tap to Pay                                                  | [CB-31](https://linear.app/clientbridgeca/issue/CB-31) | Partly automated |
| 5. Sell at the desk and online          | Tips and discounts                                          | [CB-32](https://linear.app/clientbridgeca/issue/CB-32) | Partly automated |
| 5. Sell at the desk and online          | Saved cards and bank accounts                               | [CB-12](https://linear.app/clientbridgeca/issue/CB-12) | Partly automated |
| 5. Sell at the desk and online          | Online shop orders and pickup                               | [CB-41](https://linear.app/clientbridgeca/issue/CB-41) | Automated        |
| 6. Invoice and get paid                 | Estimates to invoices                                       | [CB-33](https://linear.app/clientbridgeca/issue/CB-33) | Automated        |
| 6. Invoice and get paid                 | Invoices and payment links                                  | [CB-34](https://linear.app/clientbridgeca/issue/CB-34) | Automated        |
| 6. Invoice and get paid                 | Printed and shared documents                                | [CB-36](https://linear.app/clientbridgeca/issue/CB-36) | Automated        |
| 6. Invoice and get paid                 | Deposits applied to the bill                                | [CB-37](https://linear.app/clientbridgeca/issue/CB-37) | Automated        |
| 7. Gift cards, packages and memberships | Package, membership and gift card items                     | [CB-15](https://linear.app/clientbridgeca/issue/CB-15) | Automated        |
| 7. Gift cards, packages and memberships | Gift cards: sell and redeem                                 | [CB-38](https://linear.app/clientbridgeca/issue/CB-38) | Automated        |
| 7. Gift cards, packages and memberships | Packages: sell, use and expire                              | [CB-39](https://linear.app/clientbridgeca/issue/CB-39) | Automated        |
| 7. Gift cards, packages and memberships | Memberships: renewals and failed payments                   | [CB-40](https://linear.app/clientbridgeca/issue/CB-40) | Automated        |
| 8. Refunds and the books                | Refunds and credit notes                                    | [CB-42](https://linear.app/clientbridgeca/issue/CB-42) | Automated        |
| 8. Refunds and the books                | Disputes and chargebacks                                    | [CB-43](https://linear.app/clientbridgeca/issue/CB-43) | Automated        |
| 8. Refunds and the books                | Bookkeeper reports and exports                              | [CB-45](https://linear.app/clientbridgeca/issue/CB-45) | Partly automated |
| 8. Refunds and the books                | GST/HST returns                                             | [CB-46](https://linear.app/clientbridgeca/issue/CB-46) | Automated        |
| 8. Refunds and the books                | Payouts and fee reconciliation                              | [CB-47](https://linear.app/clientbridgeca/issue/CB-47) | Partly automated |
| 8. Refunds and the books                | Staff pay and T4A                                           | [CB-48](https://linear.app/clientbridgeca/issue/CB-48) | Partly automated |
| 9. Talk to clients                      | Inbox: two-way texting                                      | [CB-49](https://linear.app/clientbridgeca/issue/CB-49) | Partly automated |
| 9. Talk to clients                      | STOP and texting consent                                    | [CB-50](https://linear.app/clientbridgeca/issue/CB-50) | Automated        |
| 9. Talk to clients                      | Broadcasts to consenting clients                            | [CB-51](https://linear.app/clientbridgeca/issue/CB-51) | Automated        |
| 9. Talk to clients                      | Intake forms                                                | [CB-53](https://linear.app/clientbridgeca/issue/CB-53) | Partly automated |
| 9. Talk to clients                      | Contracts and signatures                                    | [CB-54](https://linear.app/clientbridgeca/issue/CB-54) | Automated        |
| 9. Talk to clients                      | Google review requests                                      | [CB-55](https://linear.app/clientbridgeca/issue/CB-55) | Partly automated |
| 10. Work anywhere                       | Offline mode and reconnect                                  | [CB-56](https://linear.app/clientbridgeca/issue/CB-56) | Partly automated |
| 10. Work anywhere                       | Multi-tab and multi-device sync                             | [CB-57](https://linear.app/clientbridgeca/issue/CB-57) | Partly automated |
| 10. Work anywhere                       | Staff push notifications                                    | [CB-59](https://linear.app/clientbridgeca/issue/CB-59) | Partly automated |
| 10. Work anywhere                       | Mobile app on phones, tablets and screen readers            | [CB-60](https://linear.app/clientbridgeca/issue/CB-60) | Partly automated |
| 11. Platform and launch                 | Admin console                                               | [CB-65](https://linear.app/clientbridgeca/issue/CB-65) | Partly automated |
| 11. Platform and launch                 | Marketing site                                              | [CB-66](https://linear.app/clientbridgeca/issue/CB-66) | Partly automated |
| 11. Platform and launch                 | App Store and Google Play release                           | [CB-70](https://linear.app/clientbridgeca/issue/CB-70) | Manual           |
| 11. Platform and launch                 | Full business day on staging                                | [CB-68](https://linear.app/clientbridgeca/issue/CB-68) | Manual           |

---

## 1. Get set up

A new owner signs up, sets up the business, brings in the team, connects Stripe, picks a plan and charges the right tax.

**Linear project:** [1. Get set up](https://linear.app/clientbridgeca/project/1-get-set-up-c5ac21ce18c7)

**Walk on staging:** Sign up as a new owner, set up the business with its brand, invite a staff member who signs in on a phone, connect Stripe, start the plan and ring up a taxed sale.

### Sign-up and sign-in: two-factor, security keys and recovery (CB-1)

**Covers:** Web Login and Setup > Account & plan, mobile Login and Account & plan, the auth service, Mailpit or real email on staging
**Before you start:** A fresh email address you can read; a Google account on the same address; an authenticator app; a security key or platform passkey on a laptop; web, an iPhone and an Android phone with the staging build

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Email lands in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Mail to the demo's `.example` addresses isn't sent, so use an address you can read.

**QA steps**

1.  From the marketing site, click Start free.
    **Expect:** the browser lands on `/signup`, not the sign-in page.
2.  Sign up with the new email and enter a wrong code, then the mailed code.
    **Expect:** the wrong code is refused with a plain message; the right one opens onboarding. Six wrong codes stop that code with a message that says so; Send a new code then works.
3.  Reload while confirming.
    **Expect:** you stay signed in and are not sent back to confirm again.
4.  Sign out and back in on web, iPhone and Android.
    **Expect:** each lands on Today; on mobile, signing out reaches Sign in right away, and killing and reopening the app keeps you signed in.
5.  Reset the password with the emailed code on web and on a phone, with and without a second factor on.
    **Expect:** you are signed in on that device only; the old password fails. With a second factor on, the right code is accepted and the second factor is asked for before the new password. Six wrong codes stop that code with a message that says so; Send a new code then works.
6.  Change the password in Setup > Account & plan.
    **Expect:** the other devices are signed out at their next request; reusing the current password is refused with a plain message.
7.  Sign in with Google on the same address.
    **Expect:** the same account and business open; on mobile the Google button shows the unavailable state.
8.  Try a wrong password five times.
    **Expect:** the same error each time and no detail about whether the account exists.
9.  Turn on an authenticator app on web, then sign out and in with a wrong code and the right one.
    **Expect:** a QR code and a code check; backup codes are shown once; the wrong code is refused and the right one signs in.
10. Sign in with a code on iPhone and Android.
    **Expect:** both accept the authenticator code.
11. Sign in with one backup code, then try it again.
    **Expect:** the first use works, the second is refused, and Show codes lists it as used on the business's date.
12. On web, add a security key, sign in with password and key, then remove it.
    **Expect:** the removed key no longer signs in. Keys are web only: on mobile, an account whose only second factor is a key is asked to add an authenticator or backup codes on the web.
13. On web, stop a password reset at its new-password step, go back to the sign-in page and enter a wrong password, then do the same and sign in as a different account.
    **Expect:** what you typed decides: the wrong password is refused and the other account opens, whatever session the browser still held.

**Done when:** Every step passes on web, iPhone and Android with no workaround, each second factor can be added, used and removed, and a used backup code never works twice.

**By hand only**

- Signing in through a real Google account's consent screen. The test tier signs in through a stand-in Google, and the staging smoke checks that sign-in starts at Google with staging's client and callback.

**Automated by**

- `XB-E2E-01 (web)`
- `XB-E2E-02 (web)`
- `XB-E2E-03 (web)`
- `NATIVE-IOS-01 (native-ios, native-android)`
- `web: auth.e2e.ts › signup has its own entry link and invites explain a missing token`
- `web: auth.e2e.ts › a new account stays on the code step, through a reload, until its email is confirmed`
- `web: auth.e2e.ts › an account whose identity was recreated confirms its email instead of looping`
- `web: auth.e2e.ts › auth errors offer a clean return to sign in`
- `web: auth.e2e.ts › sign-in, signup and reset validation at <width>px`
- `web: auth.e2e.ts › a password reset on an account with a second factor confirms it, then saves the new password`
- `web: auth.e2e.ts › a reset left half-finished by a reload can start again`
- `web: auth.e2e.ts › the credentials typed decide the account, whatever session the browser still holds`
- `web: auth.e2e.ts › too many wrong codes at sign-up ask for a new one, and it confirms the email`
- `web: auth.e2e.ts › too many wrong codes on a reset ask for a new one, and it resets the password`
- `mobile: auth.recovery.yaml (recovery end to end, unregistered)`
- `mobile: staff.yaml (sign-in entry and Google unavailable, unregistered)`
- `XB-E2E-04 (web)`
- `ID-E2E-02 (web)`
- `ID-E2E-03 (web)`
- `ID-E2E-04 (web)`
- `ID-E2E-05 (web)`
- `ID-E2E-06 (web)`
- `NATIVE-AUTH-01 (native-ios, native-android)`
- `NATIVE-AUTH-02 (native-ios, native-android)`
- `NATIVE-AUTH-03 (native-ios, native-android)`
- `connect: smoke/auth.smoke.ts › recovery codes are throttled per address once a minute's tries run out`
- `connect: smoke/auth.smoke.ts › Google sign-in starts at Google with this deployment's client and callback`

**Depends on:** Nothing

### Business onboarding and branding (CB-3)

**Covers:** Web and mobile Onboarding, Setup > Business, Get set up, Connect business, booking, pay and shop pages
**Before you start:** A new account from CB-1 with no business

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Onboard a Nova Scotia pet groomer.
   **Expect:** Today opens; Setup shows the Atlantic zone, HST registration off and pets as the subject.
2. Onboard a home cleaning business and a client-only salon on other accounts.
   **Expect:** the cleaner records properties; the salon shows no subject fields anywhere.
3. Set colour, tagline, logo and cover on web, then change the logo from a phone.
   **Expect:** the business page, booking page, pay page and shop all show the new brand and favicon.
4. Open Today, Schedule, Clients, Payments and Inbox with no data.
   **Expect:** each explains what to add first; the Get set up checklist ticks items as they are done.
5. Change the province in Sales tax, then charge tax on a sale and try to change it again.
   **Expect:** it changes until a document has charged tax, and the time zone stays as it was; after that it is locked, with a reason.

**Done when:** A new business looks like itself on every Connect page within five minutes of signing up, and each industry gets the right subject.

**Automated by**

- `ID-E2E-01 (web)`
- `XB-E2E-01 (web)`
- `CFG-E2E-05 (web)`
- `CFG-E2E-06 (web)`
- `CFG-E2E-07 (web)`
- `CFG-E2E-08 (web)`
- `CFG-E2E-09 (web)`
- `CFG-E2E-10 (web)`
- `CFG-E2E-11 (web)`
- `CFG-E2E-12 (web)`
- `ID-E2E-07 (web)`
- `NATIVE-CFG-01 (native-ios, native-android)`
- `NATIVE-CFG-03 (native-ios, native-android)`
- `connect: publicLanding.e2e.ts › business favicon follows the homepage and booking branding`
- `connect: publicLanding.e2e.ts › empty businesses do not advertise unavailable services or products`
- `connect: publicLanding.e2e.ts › a phone is offered plan your visit only when there is something to jump to`
- `web: auth.e2e.ts › existing business never flashes onboarding during sign-in or a slow reload`

**By hand only**

- Pick a logo from the photo library on a real iPhone, including a HEIC photo, and on a real Android phone. NATIVE-CFG-03 covers the simulator and the emulator, whose pickers differ from a real phone's. **Expect:** it uploads, saves and shows on the business, booking, pay and shop pages.

**Depends on:** CB-1

### Team invites and role permissions (CB-4)

**Covers:** Setup > Team & hours, accept-invite page, role gates on every screen and endpoint, web and mobile
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; two fresh email addresses for invitees

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Connect runs at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Email lands in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Mail to the demo's `.example` addresses isn't sent, so use an address you can read.

**QA steps**

1. Invite a staff member and an admin; accept each in another browser (accepting is web only).
   **Expect:** each joins with the invited, verified address; an account with another email is refused. Inviting an address that already has an invite or is on the team is refused, and the next invite starts from Staff.
2. Resend one invite and revoke another, then open the revoked link.
   **Expect:** the revoked link explains it is no longer valid.
3. As staff on web, iPhone and Android: open every destination.
   **Expect:** own bookings and hours only, Payments > Sales and My pay only, Inbox > Messages only, Setup > Team & hours and Account & plan only.
4. As staff, try a refund, a void, a restock and editing another member's hours.
   **Expect:** each is refused with a worded reason.
5. As admin: open owner-only settings (Plan).
   **Expect:** everything else is reachable; Plan is not.
6. Set a member's title, colour, photo and the services they offer.
   **Expect:** the schedule and booking page reflect them; the booking page shows the photo once the member is on the public team in Business profile.
7. Downgrade an admin to staff while their phone and browser are open.
   **Expect:** finance screens and data disappear from both without a sign-out.
8. Invite the owner of another demo business as staff and accept.
   **Expect:** joining opens the new business; they can switch between both from the sidebar on web and Setup on mobile, a new sign-in asks which to open, and each shows only its own data.

**Done when:** Each role sees and can do exactly its list on web, iPhone and Android, and the server refuses the rest.

**Automated by**

- `SEC-E2E-01 (web)`
- `SEC-E2E-02 (web)`
- `SYN-E2E-02 (web)`
- `FLOW-08-A (journeys)`
- `MSG-E2E-13 (web)`
- `SALE-E2E-11 (web)`
- `PLN-E2E-01 (web)`
- `web: auth.e2e.ts › an invite joins the account that signs up with the invited email`
- `web: auth.e2e.ts › an invite refuses an account with a different email`
- `web: auth.e2e.ts › an invitee confirms the email first, then lands back on the invite and joins`
- `web: shell.e2e.ts › staff: payments, inbox and setup show only what staff can use`
- `mobile: staff.yaml (reduced Payments, Inbox and Setup, unregistered)`
- `sync: revocation.e2e.ts › live renames reach the replica; downgrade, deletion and removal purge its data`
- `TEAM-E2E-01 (web)`
- `TEAM-E2E-02 (web)`
- `TEAM-E2E-03 (web)`
- `TEAM-E2E-04 (connect)`
- `TEAM-E2E-05 (web)`
- `SCH-E2E-06 (journeys)`
- `NATIVE-TEAM-01 (mobile: staff.invites.yaml)`
- `NATIVE-TEAM-02 (mobile: business.switch.yaml)`
- `NATIVE-TEAM-03 (mobile: staff.downgrade.yaml)`

**Depends on:** Nothing

### Removing a team member (CB-23)

**Covers:** Setup > Team & hours removal dialog, schedule, Connect, the removed member's devices
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Remove a member with future visits, a series and a class schedule, choosing reassign.
   **Expect:** the summary counts the visits moved and names each series and class schedule with its new member; each visit lands on a member who offers the service, and Any available member gives it to someone with hours set that day before someone with none set.
2. Remove another, choosing cancel.
   **Expect:** their visits are cancelled, clients who take texts get one, and the summary counts them.
3. Remove a member when no one can take a schedule, then when no one can take one of their visits.
   **Expect:** each is refused and nothing changes: the schedule is named, with the day when the member chosen is busy, and the visits nobody can take move to the top of the list, marked with why.
4. Open Staff pay.
   **Expect:** the removed member is still listed while owed, and the removal dialog says what they are owed.
5. Remove a member whose phone is offline, then bring it back online.
   **Expect:** the business and its data disappear from their phone.

**Done when:** Removing someone never leaves a visit without a member or a seat without a teacher, and their devices keep nothing from the business.

**Automated by**

- `FLOW-08-A (journeys)`
- `SCH-E2E-06 (journeys)`
- `TEAM-E2E-06 (journeys)`
- `TEAM-E2E-07 (journeys)`
- `SYN-E2E-30 (sync)`
- `NATIVE-SYN-01 (mobile: offline.removal.yaml)`
- `NATIVE-TEAM-04 (mobile: staff.removal.yaml)`

**Depends on:** Nothing

### Stripe payments setup (CB-5)

**Covers:** Setup > Getting paid on web and mobile, Stripe embedded onboarding and account management
**Before you start:** Staging with Stripe in test mode; a new business from CB-3 with no Stripe account

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Start onboarding and complete Stripe's test identity.
   **Expect:** back in the app, Getting paid reads ready for payments and payouts.
2. On another business, leave a requirement unfinished.
   **Expect:** the app names exactly what is missing in plain words, with Stripe's reason when it rejected a detail.
3. Swap the bank for Stripe's failing test account (transit 11000, institution 000, account 000111111116), send a manual payout in the Stripe sandbox, and press Check again.
   **Expect:** Getting paid shows payouts paused and asks for a working bank account, while cards still work.
4. Open bank details in account management.
   **Expect:** Stripe asks for its own sign-in code before showing them.
5. Take a $10 test card payment once ready (card 4242).
   **Expect:** the payment is recorded and appears in Payments.

**Done when:** An owner can tell at a glance whether they can take payments and receive payouts, and why not.

**By hand only**

- Completing Stripe-hosted identity verification as a person, including Stripe's sign-in and its terms.
- Entering the code Stripe's sign-in sends before it shows bank details.
- Swapping the bank for Stripe's failing test account in step 3: Stripe refuses bank writes by API on these accounts, and its sign-in stops a headless browser.

**Automated by**

- `STR-E15 (stripe)`
- `STR-E09 (stripe)`
- `STR-E13 (stripe)`
- `STRIPE-BROWSER-05 (stripe)`
- `NATIVE-CFG-02 (native-ios, native-android)`
- `web: payouts.e2e.ts › payment account entrypoints preserve navigation when payment tools are offline`
- `connect: smoke/staff.smoke.ts › signs in to today and reads the payment account`

**Depends on:** CB-3

### Plan billing: trial, purchase, seats and read-only (CB-6)

**Covers:** Setup > Account & plan on web (mobile shows the plan read-only), Stripe Checkout and Billing Portal, shell notices, the read-only gate on API and Connect
**Before you start:** Staging with Stripe in test mode; a new business on its trial; Cedar Coast Pet Care for an existing trial; Stripe test clocks

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Open Plan on a new business.
   **Expect:** 14 days of trial, no card asked for.
2. Subscribe to Premium yearly during the trial.
   **Expect:** Checkout shows the remaining trial, the CAD price and the tax line; the return lands on the plan, which shows the yearly price.
3. Invite a staff member on Premium.
   **Expect:** the seat quantity in Stripe rises by one; the last free seat on a trial fills once and the next invite is refused.
4. Open the Billing Portal, change the card and cancel the plan.
   **Expect:** the return lands on the plan in Setup > Account & plan, which says when it ends instead of when it renews and offers no switch until the cancellation is undone.
5. Advance a test clock past a failed renewal.
   **Expect:** past due, then read-only after cancellation, with the plan page saying a payment ended it and when; records stay readable and exportable.
6. While read-only, try a booking and a move from Connect, and a new invoice on web and phone.
   **Expect:** each is refused in words; the owner can still revoke invites, cancel broadcasts and settle money.
7. Check the trial reminder emails near day 14.
   **Expect:** one at 09:00 local three days before the last morning of the trial, and one on that morning.
8. Let a trial lapse on a business with an active client membership.
   **Expect:** the owner gets one email saying the memberships still charge.

**Done when:** Every business is trialing, paying through Stripe or read-only, and the owner can see which and why.

**Before production**

- Stripe Tax registrations, and Smart Retries set to cancel the subscription after the last retry, in the live Dashboard.

**Automated by**

- `PLN-E2E-01 (web)`
- `PLN-E2E-02 (web)`
- `PLN-E2E-03 (web)`
- `PLN-E2E-07 (web)`
- `PLN-E2E-08 (web)`
- `FLOW-08-B (journeys)`
- `SYN-E2E-25 (sync)`
- `OPS-E2E-02 (web)`
- `PLN-E2E-04 (stripe)`
- `PLN-E2E-05 (stripe)`
- `PLN-E2E-06 (stripe)`
- `PLN-E2E-09 (stripe)`
- `NATIVE-PLN-01 (native-ios, native-android)`

**Depends on:** CB-3

### Sales tax by province (CB-7)

**Covers:** Setup > Sales tax on web and mobile, item tax class, invoice and sale tax lines
**Before you start:** Maple and Main Hair Studio (ON, HST), Birchbark (BC, GST + PST), Clearcoat Mobile Detailing (QC, GST + QST), a new Nova Scotia business

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Ontario, tax on: invoice a $100 service.
   **Expect:** $13 HST.
2. BC: a service set to GST only and a product set to standard on one invoice.
   **Expect:** GST on both, PST only on the product.
3. Mark one line exempt.
   **Expect:** no tax on it.
4. Quebec: invoice a $100 service.
   **Expect:** GST and QST as separate lines.
5. Nova Scotia: invoice dated after 2025-04-01.
   **Expect:** 14% HST.
6. Turn tax registration off.
   **Expect:** nothing is charged anywhere, including the shop and booking deposits.
7. Change a tax setting after issuing an invoice.
   **Expect:** the issued invoice keeps its tax.

**Done when:** Every taxed figure matches a hand calculation for the province.

**Automated by**

- `ID-E2E-01 (web)`
- `BILL-DOC-01 (web)`
- `BILL-DOC-21 (web)`
- `NATIVE-BILL-01 (native-ios, native-android)`
- `STRIPE-BROWSER-07 (stripe)`
- `FIN-DEPOSIT-11 (stripe)`

**Depends on:** Nothing

## 2. Clients and catalog

The business loads its clients, what they book for, and the services and products it sells.

**Linear project:** [2. Clients and catalog](https://linear.app/clientbridgeca/project/2-clients-and-catalog-662d8a53883f)

**Walk on staging:** Add a client with a pet and a note, tag them and merge a duplicate, then add a service and a product with stock and see both on the booking page and in Sales.

### Client records: add, edit and search (CB-8)

**Covers:** Clients on web and mobile, the command palette and mobile Search, booking pickers
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Add a client on a phone.
   **Expect:** they appear on web within seconds; a phone number another client already has is refused, with a button to open that client.
2. Find them by phone number, with and without the country code, and by name without accents or by pet, in the web directory, the command palette and mobile Search.
   **Expect:** each finds them.
3. Edit their name on web.
   **Expect:** the phone shows the change.
4. Archive them.
   **Expect:** gone from search and booking pickers; their invoices remain; their record offers Restore instead of Book, Message and Invoice, and the server refuses new work for them; restore brings them back.
5. Archive two clients in bulk, then restore one.
   **Expect:** each ends in the state chosen.
6. As owner, then as staff, open a client.
   **Expect:** lifetime value shows only for the owner and admin; staff see only their own visits, labelled Your visits, Your upcoming visits and Your next visit.

**Done when:** A client record reads the same on web, iPhone and Android after every change.

**Automated by**

- `CRM-E2E-01 (web)`
- `CRM-E2E-09 (web)`
- `CRM-E2E-15 (web)`
- `CRM-E2E-16 (web)`
- `CRM-E2E-17 (web)`
- `NATIVE-CRM-01 (native-ios, native-android)`
- `NATIVE-CRM-03 (native-ios, native-android)`
- `CRM-E2E-06 (journeys)`
- `FLOW-04-A (journeys)`
- `mobile: clients.record.yaml (walk, unregistered)`

**Depends on:** Nothing

### Client subjects: who or what is booked (CB-9)

**Covers:** Client record subjects on web and mobile, booking composer, Connect details step
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Brightwater Home Cleaning (properties); Lakeside Learning Studio (students); Northlight Security (sites); Clearcoat (vehicles)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. For step 6, run `make configure-demo-admin`, restart `make dev-api` and run `make dev-admin` ([http://localhost:8711](http://localhost:8711)). Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Add a dog with breed, weight and temperament.
   **Expect:** it shows on the record on web and mobile.
2. Book the dog.
   **Expect:** the groomer sees the dog on the booking and on Today on their phone.
3. At Northlight, book online with a new site name and address, book again with the same name in different case and spacing, then book with a new name at that address.
   **Expect:** the site and its address appear once on the client record, with all three bookings on it.
4. At Lakeside, add a student with grade and school, and set who may collect them with one must-not-collect person.
   **Expect:** the composer offers the student; their visits show who may collect them and the must-not-collect alert.
5. At Northlight, add equipment to a site.
   **Expect:** model, serial and warranty end are kept.
6. In the admin console, change Birchbark's edition to properties.
   **Expect:** existing pets still show with their details.
7. Remove a subject that has past and upcoming visits.
   **Expect:** the record no longer lists it; its history and upcoming visits still name it.

**Done when:** Staff always know which pet, student, property, site or vehicle a visit is for.

**Automated by**

- `CRM-E2E-03 (web)`
- `CRM-E2E-08 (web)`
- `CRM-E2E-10 (web)`
- `CRM-E2E-18 (web)`
- `CRM-E2E-19 (web)`
- `OPS-E2E-02 (web)`
- `NATIVE-CRM-04 (native-ios, native-android)`
- `CRM-E2E-05 (journeys)`
- `CRM-E2E-11 (journeys)`

**Depends on:** Nothing

### Client notes, photos and history (CB-10)

**Covers:** Client notes, booking notes, photos, client history on web and mobile, and the client's photo on Connect
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a client with a year of history

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Connect runs at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Add a note on a phone and pin it on web.
   **Expect:** both devices show it pinned.
2. Delete the note after the confirm.
   **Expect:** it is gone on both devices.
3. Add a note to a booking, and pin one client note but not another.
   **Expect:** the booking panel shows staff the booking note with who wrote it, beside the pinned client note marked Pinned; the unpinned note stays on the client record.
4. Upload a client photo on web.
   **Expect:** it appears on mobile, beside the greeting on the manage link of a visit staff booked and beside Welcome back after a text-code sign-in on Connect, only after the upload is confirmed; the manage link of a visit booked online shows no photo.
5. After a visit, open the timeline.
   **Expect:** booking, invoice, payment and message, newest first.
6. Scroll past the device's history window.
   **Expect:** older items load from the server without gaps or duplicates.

**Done when:** The full story of a client fits on one screen and agrees across devices.

**Automated by**

- `CRM-E2E-02 (web)`
- `CRM-E2E-21 (web)`
- `FILES-E2E-01 (web)`
- `CRM-E2E-22 (connect)`
- `CRM-E2E-12 (journeys)`
- `FLOW-04-A (journeys)`
- `SYN-E2E-29 (sync)`
- `NATIVE-CRM-05 (native-ios, native-android)`
- `web: sync.e2e.ts › history older than the device window is read from the API`

**Depends on:** Nothing

### Client tags and duplicate merge (CB-11)

**Covers:** Client tags, merge dialog on web and mobile
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Amelie Tremblay, a seeded duplicate of the regular Amélie Tremblay: she booked her second dog Pistache online from her work number

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Tag two clients from the directory, then take the tag off one of them.
   **Expect:** the tag shows on both records and as a broadcast audience of two, then of one; the tag editor closes once saved.
2. Merge Amelie Tremblay into Amélie Tremblay.
   **Expect:** each side shows its phone number; Pistache, the note and the booking request move to the kept record; note history survives.
3. Try to merge a record that has payments, settled or still going through, into another.
   **Expect:** refused with a reason; nothing moves.

**Done when:** Duplicates can be cleaned up without losing a subject, note or visit, and money is never moved by a merge.

**Automated by**

- `CRM-E2E-04 (web)`
- `CRM-E2E-13 (web)`
- `FLOW-04-B (journeys)`
- `NATIVE-CRM-06 (native-ios, native-android)`

**Depends on:** Nothing

### Services, classes and resources (CB-13)

**Covers:** Services & products editor on web and mobile, Setup > Rooms & equipment, booking page
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Ridgeline Strength Studio (Studio and Turf); Riverbend Driving School (three cars)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Connect runs at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Create a 60-minute service with a 10-minute buffer and a 25% deposit, offered by two members.
   **Expect:** the booking page offers only those members, with the right times, price and deposit.
2. Create a class of 6 and a three-day program.
   **Expect:** both appear on the booking page; the program books every day at once.
3. Give a service a pool of two rooms and book both at one time.
   **Expect:** a third overlapping booking is refused in the calendar and hidden on Connect.
4. Edit the price.
   **Expect:** the booking page shows the new price.
5. Enter a price in another currency through the API.
   **Expect:** refused with the catalog copy and nothing saved.
6. Remove a member from a service.
   **Expect:** they stop being offered on Connect and in the calendar.

**Done when:** What the owner sets on a service, class or resource is exactly what clients and staff can book.

**Automated by**

- `CFG-E2E-13 (web)`
- `CFG-E2E-15 (web)`
- `CLS-E2E-02 (journeys)`
- `SCH-E2E-05 (journeys)`
- `SCH-E2E-06 (journeys)`
- `SCH-E2E-23 (journeys)`
- `STR-E10 (web)`
- `NATIVE-CFG-04 (native-ios, native-android)`

**Depends on:** Nothing

### Products and stock (CB-14)

**Covers:** Item editor and Stock on web and mobile, Sales, invoice editor, shop
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Add a shampoo with SKU, cost, price, a photo taken on the phone, stock 3 and low at 1.
   **Expect:** it shows in Sales, the invoice editor and the shop with its image.
2. Reuse its SKU on another product.
   **Expect:** refused as taken.
3. Sell 1 at the desk, then 1 more in a second sale.
   **Expect:** 1 left and flagged low in Inventory and Products.
4. Refund the second sale in full.
   **Expect:** 2 left; a part refund leaves its units sold. Restock 5: 7 left, no longer low. Restock −2 for a miscount on the phone: 5 left.
5. Lose the network while saving opening stock, then retry.
   **Expect:** one product and one stock movement.
6. Archive the product.
   **Expect:** it leaves every selling screen; restore brings it back.

**Done when:** A product is set up once, sells the same way everywhere, and the count matches the shelf after a day of sales.

**By hand only**

- Photo from the phone camera.

**Automated by**

- `CFG-E2E-01 (web)`
- `CFG-E2E-02 (web)`
- `CFG-E2E-03 (web)`
- `CFG-E2E-04 (web)`
- `CFG-E2E-14 (web)`
- `CFG-E2E-16 (web)`
- `SALE-E2E-01 (web)`
- `SALE-E2E-10 (web)`
- `FLOW-03-A (journeys)`
- `FLOW-03-B (journeys)`
- `FLOW-03-C (journeys)`
- `NATIVE-CFG-05 (native-ios, native-android)`

**Depends on:** Nothing

## 3. Run the day

Staff open Today, set hours, book, run each visit from arrival to checkout, and nothing is left open.

**Linear project:** [3. Run the day](https://linear.app/clientbridgeca/project/3-run-the-day-58b5822a4801)

**Walk on staging:** From Today, set a member's hours, book a visit and a repeat visit, run one visit from On my way to checkout, fill a class, and end the day with nothing left open.

### Today screen (CB-44)

**Covers:** Today on web and mobile, owner and staff
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Take a payment.
   **Expect:** Today updates on web and phones within seconds.
2. Compare revenue, awaiting payment and tax set aside to the day's income and GST/HST reports.
   **Expect:** equal to the cent.
3. Check the agenda, team day and attention items.
   **Expect:** overdue invoices and open visits are listed with actions.
4. Check the next filing date.
   **Expect:** shown when it is 30 days away or less.
5. Sign in as staff.
   **Expect:** their own day only, no money.

**Done when:** Today answers how the day is going without opening a report.

**Automated by**

- `XB-E2E-08 (web), walk`
- `web: shell.e2e.ts › staff: today, schedule and clients`
- `mobile: today.yaml (walk, unregistered)`

**To automate**

- `FIN-REPORT-11` in `apps/web/e2e/reports.e2e.ts`: Today's figures equal the income and GST/HST report for the same day after sales and a refund.

**Depends on:** Nothing

### Hours, time off and closures (CB-16)

**Covers:** Setup > Team & hours on web and mobile, time off and closures, Connect open times
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Set a member to Tuesday to Saturday, 10 to 4.
   **Expect:** Connect offers nothing on Monday for them.
2. Add a day off next week.
   **Expect:** no times that day for them; others unaffected.
3. Close the business on a holiday.
   **Expect:** no one is bookable that day; the closed day stays reachable on the schedule.
4. As staff, edit your own hours offline, reload, reconnect.
   **Expect:** the week is sent exactly once.
5. Edit the same week in two browsers.
   **Expect:** one conflict, repaired explicitly without losing either edit.
6. Change hours so a future visit falls outside them.
   **Expect:** the visit is listed for review.

**Done when:** Open times always match when people are actually working.

**Automated by**

- `OFF-E2E-01 (web)`
- `OFF-E2E-02 (web)`
- `OFF-E2E-03 (web)`
- `OFF-E2E-04 (web)`
- `SYN-E2E-08 (web)`
- `SYN-E2E-24 (sync)`
- `SYN-E2E-34 (sync)`
- `sync: hours.e2e.ts (five unregistered hours outbox tests)`
- `web: shell.e2e.ts › owner: a closed day stays reachable, open times read in the business zone and reschedule changes weeks`
- `mobile: offline.hours.yaml (unregistered)`

**To automate**

- `SCH-E2E-08` in `apps/web/e2e/hours.e2e.ts`: Time off and a closure set from the UI remove those times on Connect.

**Depends on:** Nothing

### Calendar: book, move and cancel (CB-17)

**Covers:** Schedule on web (day, week, month, staff, agenda) and mobile (day and agenda), booking composer and panel
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Connect runs at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Book from the composer.
   **Expect:** a draft follows the form on the calendar, then the visit appears on web and the member's phone.
2. Try to double-book the same member.
   **Expect:** refused, naming the clash.
3. Drag the visit to a new time and resize it.
   **Expect:** the move check passes and both devices show the new time.
4. Move into a slot where the room is taken.
   **Expect:** refused with free alternatives named.
5. Cancel the visit.
   **Expect:** the slot opens on Connect.
6. Open each view on web and both views on mobile.
   **Expect:** the same visits in the business zone, even from a laptop in another zone.

**Done when:** Every booking change made on one device shows the same on every other.

**By hand only**

- Drag on a phone and a tablet.

**Automated by**

- `SCH-PILOT-01 (web)`
- `SCH-E2E-05 (journeys)`
- `web: shell.e2e.ts › owner: schedule, booking panel, classes and repeat visits`
- `web: shell.e2e.ts › owner: a closed day stays reachable…`
- `mobile: today.yaml (walk, unregistered)`

**To automate**

- `SCH-E2E-09` in `apps/web/e2e/bookings.e2e.ts`: Resize and reassign across replicas with the move check's problem and alternatives.

**Depends on:** Nothing

### Visit flow: on my way to checkout (CB-18)

**Covers:** Today and the booking panel on web and mobile, check-in sheet, Complete and No-show, auto-complete job
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Northlight Security for On my way; a visit with a form and a deposit outstanding

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Tap On my way on a house call.
   **Expect:** the preview shows the text; the client gets it; Today shows the member on the way.
2. Check the client in.
   **Expect:** the sheet lists what the visit still needs (form, contract, deposit) with links to finish each; undo restores the visit.
3. Open checkout from the visit.
   **Expect:** the ticket opens with the visit on it.
4. Mark one visit Completed and another No-show.
   **Expect:** both refused before start; after start, the no-show keeps its deposit.
5. Leave a third visit open past midnight.
   **Expect:** it is completed the next morning; a never-approved request is cancelled.

**Done when:** Every visit ends in the right state from any device, and none is left open overnight.

**Automated by**

- `STR-E04 (stripe), forfeited deposit only`

**To automate**

- `SCH-E2E-10` in `apps/web/e2e/journeys/visit.journey.ts`: On my way, check-in with needs, undo, checkout with the visit on the ticket.
- `SCH-E2E-11` in `apps/web/e2e/journeys/visit.journey.ts`: No-show forfeits the deposit; complete and no-show refused before start.
- `SCH-E2E-12` in `apps/web/e2e/journeys/visit.journey.ts`: The worker completes past visits and cancels stale requests overnight.

**Depends on:** Nothing

### Repeat visits (CB-19)

**Covers:** Series composer and Repeat visits on web and mobile
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Create a weekly series of 6 across a daylight-saving change.
   **Expect:** every visit keeps its local time.
2. Create a series of 61.
   **Expect:** refused at 60, with an end date offered instead.
3. Change one visit, then this and following, then all.
   **Expect:** each scope changes only the visits it names.
4. Move the series to another weekday, then cancel it from one visit.
   **Expect:** every future visit is cancelled; past ones stay.
5. Create a series where one date clashes.
   **Expect:** the clash is named with suggestions.

**Done when:** A regular client's series can be managed in one action and never drifts across DST.

**Automated by**

- `web: shell.e2e.ts › owner: schedule, booking panel, classes and repeat visits (walk only)`

**To automate**

- `SCH-E2E-13` in `apps/web/e2e/bookings.e2e.ts`: Weekly series across DST, change following, cancel all.
- `SCH-E2E-14` in `apps/web/e2e/bookings.e2e.ts`: Series retry notices and a clashing date.

**Depends on:** Nothing

### Classes, waitlists and programs (CB-20)

**Covers:** Classes and program board on web and mobile (creating a program is web only), Connect class and program booking, seat notices, class messages
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 (puppy class); Lakeside Learning Studio (Fall Coding Camp); Ridgeline (full class)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect worker`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Fill a class of 6 online.
   **Expect:** the 7th joins the waitlist; the roster lists all six.
2. Cancel one seat.
   **Expect:** the first person waiting is promoted and texted once.
3. Reply STOP from the waiting client before the notice goes.
   **Expect:** no notice is sent.
4. Enrol a family in the camp on Connect with a card deposit.
   **Expect:** every day is booked, one invoice for the whole camp, the deposit part-pays it.
5. Cancel the enrolment.
   **Expect:** every day ahead is cancelled, the invoice voided and the deposit refunded.
6. Text everyone booked in a session.
   **Expect:** each booked client gets it once, except anyone who sent STOP.

**Done when:** Classes and programs run without touching the database, and every seat and invoice agrees.

**Automated by**

- `CLS-E2E-01 (journeys)`
- `CLS-E2E-02 (journeys)`
- `FLOW-06-A (journeys)`
- `MSG-E2E-14 (journeys)`
- `FIN-DEPOSIT-10 (stripe)`
- `CLS-E2E-03 (journeys)`
- `CLS-E2E-04 (web)`
- `FIN-DEPOSIT-15 (stripe)`

**Depends on:** Nothing

### Crew jobs, visit records and photos (CB-21)

**Covers:** Booking panel crew, visit records, job photos on web and mobile, insurance receipt
**Before you start:** Northlight Security (two-person install); Harbourside Massage and Wellness (SOAP notes); Foothills Lawn and Garden (photos)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Add a helper to an install.
   **Expect:** the helper's calendar is blocked for the visit; a busy helper is refused.
2. Move the install.
   **Expect:** the helper's block moves with it, or the move is refused if they can't follow.
3. Pay the install.
   **Expect:** the line's earning is shared evenly between lead and helper at their own rates.
4. Write a SOAP note on a Harbourside visit, then amend it.
   **Expect:** both versions are kept with author and time.
5. Open the insurance receipt for a paid visit as staff and from the client's manage page.
   **Expect:** practitioner, registration and lines are right.
6. Add before and after photos and share them.
   **Expect:** the client sees them on their manage page.

**Done when:** A job's crew, records and photos are correct on every device and on the client's page.

**Automated by**

- No e2e case yet

**To automate**

- `SCH-E2E-15` in `apps/web/e2e/journeys/visit.journey.ts`: Crew block follows a move, refuses a busy helper, splits the earning.
- `SCH-E2E-16` in `apps/web/e2e/bookings.e2e.ts`: Visit record create and amend, then the insurance receipt on Connect.
- `DOC-E2E-07` in `apps/web/e2e/files.e2e.ts`: Job photos shared to the manage page and revoked.

**Depends on:** Nothing

### Visit reminders (CB-22)

**Covers:** Setup > Messages & reminders on web and mobile, reminder texts
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a client with a real phone on staging

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Connect runs at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Open Setup > Messages & reminders.
   **Expect:** the next visit's reminder shows word for word with its send time.
2. Book a visit for tomorrow.
   **Expect:** the reminder arrives the day before with the right time, address and manage link.
3. Turn the manage link off.
   **Expect:** the next reminder carries no link.
4. Move the visit after the reminder went.
   **Expect:** no second reminder for the old time; the client gets the rescheduled text.
5. Open a reminder's preview, then cancel.
   **Expect:** the preview shows the text the client gets, and cancelling sends nothing.

**Done when:** No visit is forgotten by the client, and the reminder says exactly what the preview showed.

**Before production**

- Delivery to a real handset.

**Automated by**

- `web: previews.e2e.ts › a reminder shows the message before it goes out, and cancelling sends nothing`

**To automate**

- `MSG-E2E-17` in `apps/web/e2e/journeys/communication.journey.ts`: The worker sends one reminder matching the preview, and none after a reschedule.

**Depends on:** Nothing

## 4. Book online

Clients find the business, book and pay a deposit, and change their plans without calling.

**Linear project:** [4. Book online](https://linear.app/clientbridgeca/project/4-book-online-216ab0a93dc7)

**Walk on staging:** As a new client, book a visit with a deposit from the business's own site, come back as that client by SMS code, add a product, then reschedule from the link.

### Online booking with deposits (CB-24)

**Covers:** Connect booking page, Setup > Booking page & rules, approving and declining requests on Today and the schedule (web and phone), the reaper job
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 (approval for new clients); Cedar Coast (no approval)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. As a new client on a phone, book a service with a deposit and pay with card 4242.
   **Expect:** Birchbark shows a request waiting for approval; the deposit is collected.
2. Approve the request from Today or the schedule, then decline a second paid request.
   **Expect:** each client is told once; the approved visit shows on web and the member's phone with the deposit; the declined deposit is refunded to the card and its time opens up again.
3. At Cedar Coast, book a 30-minute walk.
   **Expect:** confirmed at once.
4. Change lead time, horizon and start step in Setup.
   **Expect:** Connect offers only times inside them.
5. Two browsers race for the last time.
   **Expect:** one wins; the loser sees the time taken and nothing else is created.
6. Start a deposit and abandon it.
   **Expect:** the reaper cancels the booking and frees the time.
7. Reload half way through.
   **Expect:** the contact details are restored, for that business only.
8. Add the confirmed visit to a calendar from the confirmation.
   **Expect:** the event has the visit's time in the business time zone.

**Done when:** A client can book and pay a deposit without contacting the business, and staff see exactly what was booked and paid.

**Automated by**

- `SCH-E2E-03 (journeys)`
- `SCH-E2E-04 (journeys)`
- `SCH-E2E-18 (journeys)`
- `SCH-E2E-19 (journeys)`
- `XB-E2E-12 (connect)`
- `XB-E2E-22 (connect)`
- `FIN-DEPOSIT-04 (stripe)`
- `STR-E17 (stripe)`
- `STR-E28 (stripe)`
- `SCH-E2E-17 (stripe)`
- `NATIVE-SCH-01 (native-ios, native-android)`
- `connect: publicBooking.e2e.ts › a new client's online booking waits for approval and opens the manage link`
- `connect: publicBooking.e2e.ts › a client books a confirmed visit where new clients need no approval`
- `connect: publicBooking.e2e.ts › anyone books with any member, and a refused or unreachable booking reads as such`

**Depends on:** Nothing

### Returning-client sign-in by text code (CB-25)

**Covers:** Connect returning-client verification by SMS code
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a client with a pet

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-connect`. Open Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Book as a returning client and verify the texted code, on a wide screen and in the embedded page on a phone.
   **Expect:** the existing pet is offered and the stored contact is kept; on a phone the code buttons fit and the welcome shows once; a number with no record can try another.
2. Edit the contact details after verifying.
   **Expect:** the proof is cleared, the panel asks for a code again instead of offering the saved pets (also on the embedded page's details step), and nothing is written until confirmed.
3. Archive the client, then try to book with the old proof.
   **Expect:** refused with a plain message to verify again; the panel asks for a code again.
4. Enter wrong codes past the limit.
   **Expect:** verification locks with a plain message and asks for a new code, refusing even the right one; two people verifying the same number at once each get their own proof.

**Done when:** A returning client books their own pet without retyping it, and nobody else can.

**Automated by**

- `CRM-E2E-05 (journeys)`
- `CRM-E2E-06 (journeys)`
- `CRM-E2E-07 (journeys)`
- `CRM-E2E-14 (journeys)`
- `XB-E2E-24 (connect)`

**Depends on:** Nothing

### Booking add-ons billed once (CB-26)

**Covers:** Connect extras step, booking panel add-ons (web and phone), invoice from booking, desk checkout of a visit
**Before you start:** Brightwater Home Cleaning (AB, GST, properties): owner owner@brightwater.example, cleaners joy@brightwater.example, harpreet@brightwater.example and tomasz@brightwater.example, password demo1234. Its oven, fridge, window and laundry add-ons lengthen a clean; Wei Zhang's move-out, about five days out with Harpreet (Tomasz helping), has a collected deposit and three add-ons.

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins.

**QA steps**

1. Book a Standard clean with Inside the oven online.
   **Expect:** only times long enough are offered; the summary and the confirmation give the visit's length with the add-on and list it; the visit is longer by the add-on's minutes.
2. As staff, add another add-on where the time after is taken.
   **Expect:** refused as no room; the visit keeps its length.
3. Remove one add-on, also after trimming the visit by hand.
   **Expect:** the visit shortens, never below the service length.
4. Add an add-on to a completed visit that isn't invoiced yet.
   **Expect:** added without moving the visit, and on its invoice.
5. Create the invoice from Wei Zhang's move-out and send it.
   **Expect:** each add-on is a line counted toward the member's earning (at their retail rate), the deposit reduces the balance, and the text to the client asks for the balance after the deposit.
6. Void that invoice.
   **Expect:** the visit takes add-ons again and can be invoiced again.
7. Check out a visit with an add-on at the desk, then try to add another add-on to it.
   **Expect:** the add-on is on the ticket and in the total; once the visit is on the sale it takes no more add-ons until the sale is voided.
8. Put a visit on a new desk ticket, add an add-on to it from the booking panel, then charge the ticket.
   **Expect:** the charge is refused and asks to add the visit again; once re-added the new add-on is on the ticket. Comping an add-on with a 100% line discount still goes through.

**Done when:** Add-ons always reach the invoice, are charged once and keep the visit's length right.

**Automated by**

- `SCH-E2E-07 (journeys)`
- `SCH-E2E-20 (journeys)`
- `BILL-DOC-03 (web)`
- `SALE-E2E-20 (web)`
- `NATIVE-SCH-03 (native-ios, native-android)`
- `backend: test_bookings_addons.py › test_a_visit_whose_addons_are_missing_from_the_sale_is_refused_at_the_desk`

**Depends on:** Nothing

### Reschedule and cancel by link (CB-27)

**Covers:** Connect manage page `/m/<token>`, the request and move texts, the visit's history, bell and push on web and mobile
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-connect`. Open Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. From the confirmation link (or the link in the request text), move a booking to another open time, then move it again.
   **Expect:** the page shows the move in view, even on a phone, and counts down the moves left; staff see the new time, "Moved online by the client" with when in the visit's history, the move in the bell and a push on the visit's member's and managers' phones; the client's move text has the link; after the last move allowed, Reschedule is off with the reason.
2. Cancel inside the cut-off, and also confirm a cancel the business's cut-off overtook while the page was open.
   **Expect:** refused with the reason in both cases; the page reloads to show Cancel off.
3. Cancel outside it.
   **Expect:** the slot opens, the visit's member and the managers get a push, and a paid deposit is refunded, unless it's already on a bill, which stays with the business; the page says which, also after a reload.
4. On a booking with a deposit due, pay it from the link with two tabs open, paying in one and then the other.
   **Expect:** the deposit is collected once; the second tab says it's paid, and a fresh tab offers no second payment while Stripe confirms it.
5. Open the receipt and shared photos of a past visit, and send the business a message.
   **Expect:** the message lands in the Inbox thread.

**Done when:** Clients change their plans without staff, and the business's rules are enforced on the server.

**Automated by**

- `SCH-E2E-21 (journeys)`
- `SCH-E2E-22 (journeys)`
- `XB-E2E-14 (connect)`
- `XB-E2E-23 (connect)`
- `STR-E18 (stripe)`
- `STR-E31 (stripe)`
- `NATIVE-SCH-02 (native-ios, native-android)`
- `connect: publicManage.e2e.ts › a client opens the manage link and the move picker`
- `connect: publicManage.e2e.ts › a client's fresh tab offers no second payment while Stripe confirms the deposit, and a cancel then promises its refund only if it lands`
- `connect: publicBooking.e2e.ts › a new client's online booking waits for approval and opens the manage link`
- `connect: publicBooking.e2e.ts › a client books a confirmed visit where new clients need no approval`

**Depends on:** Nothing

### Business page and website embed (CB-28)

**Covers:** Connect business page, online booking link, QR and embed code (web only), the embed script with its inline and drawer widgets, host routing
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a scratch HTML page served from another origin, for example `python3 -m http.server` in a folder holding it; Stripe's test card 4000 0027 6000 3184, which asks for 3D Secure

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect`. Open web at [http://localhost:8700](http://localhost:8700) and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins.

**QA steps**

1. Open the business page on its `<slug>.` host on a phone.
   **Expect:** cover, logo, services and links to booking and the shop on their own hosts, with nothing wider than the screen.
2. On web, open Setup > Online booking, copy the booking link and the embed code, and download the QR.
   **Expect:** the link, the QR on screen and the downloaded QR file, scanned with a phone's camera, open the booking page; the code is a `<connect-booking>` element and the `embed.js` script from the `book.` host.
3. Paste the copied code unchanged into the scratch page and open it on a phone and on a desktop, with the widget below the fold.
   **Expect:** the widget loads from the `book.` host, sizes itself to its content as it changes, and the host page never scrolls sideways.
4. Book a visit inside the embedded widget, paying the deposit with the 3D Secure test card.
   **Expect:** the check and the payment finish inside the frame, with the bank's challenge in view on the phone without scrolling, the visit shows on the schedule once, and the host page receives one `connect:success` event for `booking`.
5. Replace the code with the single script (`<script src=".../embed.js" data-slug="..." data-label="Book a visit">`), open the drawer, press Escape inside the widget, then open it and use Close.
   **Expect:** the drawer opens and closes both ways and focus returns to the launcher.
6. Repeat steps 3 to 5 in Safari and Firefox.
   **Expect:** the same results.
7. Post a message to the widget from another window.
   **Expect:** ignored; the brand renders as text.
8. Open a booking link on the wrong host and an invalid token.
   **Expect:** not found or a plain explanation, never a transaction.

**Done when:** A business can send clients to its page, its link or QR, or embed booking on its own site, and a client can book and pay a deposit through each on a phone and a desktop in Chrome, Safari and Firefox.

**Automated by**

- `EMBED-E2E-01 (connect)`
- `EMBED-E2E-02 (connect)`
- `EMBED-E2E-03 (web)`
- `EMBED-E2E-04 (stripe)`
- `EMBED-E2E-05 (connect)`
- `EMBED-E2E-06 (connect)`
- `EMBED-E2E-07 (stripe)`
- `OPS-E2E-06 (connect)`
- `XB-E2E-09 (connect)`
- `app-core: payCode.test.ts › encodes $value as the reference version $version symbol`
- `connect: publicLanding.e2e.ts › the business page on a phone shows its cover, logo and services and links to booking and the shop on their own hosts`
- `connect: shell.e2e.ts › every client page explains an invalid link without offering a transaction`
- `connect: shell.e2e.ts › the business page renders without overflow at phone width`
- `connect: smoke/connect.smoke.ts (hosts, framing, widgets)`

**Depends on:** Nothing

## 5. Sell at the desk and online

Every sale, at the desk or from the online shop, takes the right payment, tip and discount and ends with the right receipt and stock.

**Linear project:** [5. Sell at the desk and online](https://linear.app/clientbridgeca/project/5-sell-at-the-desk-and-online-3b3e608dced5)

**Walk on staging:** Ring up a visit and a product with a tip and a discount, pay one sale by saved card and one by cash, then place an online shop order and hand it over at pickup.

### Desk sales and receipts (CB-29)

**Covers:** Sales on web and mobile: ticket, held tickets, cash, receipts by text
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Ring up a groom and a shampoo for a client.
   **Expect:** totals and tax by line.
2. Ring up a walk-in with no client and pay $50 cash on a $43 total.
   **Expect:** $7 change, sale Paid.
3. Hold a ticket on web and resume it on a phone.
   **Expect:** the same lines, then paid once.
4. Lose the response after paying cash and retry.
   **Expect:** one payment and one stock movement.
5. Text the receipt to a phone number.
   **Expect:** the receipt lists each line, tax and total.
6. As front-desk staff, sell past zero stock.
   **Expect:** allowed; void and restock are refused.

**Done when:** Any sale can be rung up in under a minute and is recorded once with tax.

**Automated by**

- `SALE-E2E-01 (web)`
- `SALE-E2E-02 (web)`
- `SALE-E2E-11 (web)`
- `mobile: payments.yaml (walk, unregistered)`

**To automate**

- `SALE-E2E-13` in `apps/web/e2e/pos.e2e.ts`: Hold a ticket, resume on a second device, pay once.
- `SALE-E2E-14` in `apps/web/e2e/pos.e2e.ts`: Walk-in receipt by text matches the sale, with a failed send retried.

**Depends on:** Nothing

### Card payments at the desk (CB-30)

**Covers:** Sales card checkout on web, saved card, gift card and package tender
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web`. Open web at [http://localhost:8700](http://localhost:8700). Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Pay a sale with card 4242.
   **Expect:** Paid on web and phones.
2. Try the declined card 4000 0000 0000 0002.
   **Expect:** the sale stays open with a clear message.
3. Start a card checkout, cancel it and pay cash.
   **Expect:** Stripe shows the intent cancelled; the sale is paid once in cash.
4. Charge a client's saved card.
   **Expect:** Paid without the card form.
5. Pay part with a gift card and the rest in cash.
   **Expect:** both tenders on the receipt; the gift balance drops.

**Done when:** Every way of paying at the desk except Tap to Pay ends in a paid sale and a correct receipt.

**Automated by**

- `STR-E05 (stripe)`
- `STRIPE-BROWSER-02 (stripe), invoice decline`
- `STR-E19 (stripe)`
- `SALE-E2E-15 (web)`

**Depends on:** Nothing

### Tap to Pay (CB-31)

**Covers:** Mobile Sales and invoice payment with Stripe Terminal
**Before you start:** Staging with Stripe in test mode; an NFC iPhone and an NFC Android phone with the staging app; Stripe test cards for Terminal

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-mobile` with a development build on a real iPhone or Android phone, since Tap to Pay needs NFC. Run `make stripe-setup` once and keep `make stripe-listen` running.
- **Staging:** The staging app on real phones, against the Stripe sandbox.

**QA steps**

1. On iPhone, ring up a product and pay with Tap to Pay.
   **Expect:** Paid; receipt sent.
2. On Android, take Tap to Pay on an invoice.
   **Expect:** Paid on web too.
3. Cancel mid-tap.
   **Expect:** the sale can be edited or paid in cash.
4. Tap an Interac-only debit card.
   **Expect:** today it cannot pay (only `card_present`); record the behaviour.

**Done when:** Tap to Pay works on both platforms, and an interrupted tap never leaves a stuck sale.

**By hand only**

- Interac debit on Tap to Pay is not built.

**Before production**

- A real tap on NFC hardware with the store-signed app, on iPhone and Android; the case uses Stripe's simulated reader on the iOS simulator.

**Automated by**

- `NATIVE-PAY-03 (stripe-native)`

**Depends on:** Nothing

### Tips and discounts (CB-32)

**Covers:** Sales, invoice and estimate editors, pay link tip, Tap to Pay tip, member perk
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234. The demo has no $100 groom, no product perk and no crew, so first add a $100 GST-only service under Services & products, give Monthly Daycare a whole-percent member discount (David Okafor is its active member) and add a helper to a visit that hasn't started.

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `pay.localhost:8709`. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), Connect at `pay.staging.clientbridge.ca` and the staging app, with the same logins. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Ring up a $100 groom with a 15% tip.
   **Expect:** $15 tip, no tax on it.
2. Discount one line 10% and the sale $5.
   **Expect:** totals and tax match a hand calculation.
3. As staff, discount a sale 50%.
   **Expect:** applied without approval.
4. Pay an invoice on the pay link with a custom tip.
   **Expect:** the tip stays shown at the card step, and it shows on the receipt and under the member in Staff pay.
5. Sell a product to the member, and try a member discount that isn't a whole percent.
   **Expect:** the perk discount applies; the editor asks for a whole percent.
6. Tip a crew visit.
   **Expect:** the tip follows the crew's shares, on the desk before paying and in Staff pay after.

**Done when:** Every discounted total and tax matches a hand calculation, and every tip reaches the right person untaxed.

**Before production**

- Tip on Tap to Pay (hardware).

**Automated by**

- `BILL-DOC-01 (web), discounts`
- `DOC-E2E-06 (connect), discounted estimate`
- `FLOW-02-A (journeys), discount carried through conversion`
- `SALE-E2E-16 (web)`
- `SALE-E2E-18 (web)`
- `SALE-E2E-19 (web)`
- `PAY-E2E-04 (web)`
- `STR-E20 (stripe)`
- `NATIVE-SALE-02 (native-ios, native-android)`

**Depends on:** Nothing

### Saved cards and bank accounts (CB-12)

**Covers:** Client wallet on web and mobile, Connect payment setup page, Stripe SetupIntents and PAD mandates
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Save card 4242 on a phone and make it default.
   **Expect:** it shows as default on web.
2. Send a payment setup link and add a bank account from it.
   **Expect:** the mandate shows active; provider secrets are gone from the address bar.
3. Open the setup link with a missing token.
   **Expect:** a plain explanation and no form.
4. Remove the older card.
   **Expect:** it can no longer be charged or chosen as default.
5. On mobile, request bank authorization for a client and text them the link.
   **Expect:** the text arrives with the link; once the client finishes it, the bank account shows with an active mandate on the phone.

**Done when:** Saved methods can be managed from any device and only chargeable ones can be default.

**Before production**

- A real Canadian PAD debit clearing, which takes business days.
- A real text reaching a phone through Twilio in step 5; staging has no Twilio number yet.

**Automated by**

- `XB-E2E-13 (connect)`
- `CRM-E2E-20 (web)`
- `STR-E26 (stripe)`
- `STR-E27 (stripe)`
- `STR-E30 (stripe)`
- `NATIVE-PAY-01 (native-stripe)`
- `NATIVE-PAY-02 (stripe-native)`

**Depends on:** Nothing

### Online shop orders and pickup (CB-41)

**Covers:** Connect shop and order page, Sales > Orders on web and mobile, pickup reminder job
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect worker`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. On a phone, order a shampoo and a brush and pay with card 4242.
   **Expect:** the confirmation names the order by its sale number and still shows after a reload; the owner gets the order email and a New online order item in the bell; the order waits under Sales, Orders, To prepare; each item's stock drops once.
2. Order more than the stock, then take the last unit in one checkout while another phone has it in its cart.
   **Expect:** the quantity stops at what is left; the unit the first checkout holds shows as sold out; the second checkout is refused with a message naming the item, in view on the phone, and the item leaves its cart.
3. Open the order from the bell on a phone, start preparing it and mark it ready; do the same for another order on web.
   **Expect:** the bell opens the pickup board; the client gets one text with the order page link, or, when they turned texts off, none and the board says so; the order page shows ready.
4. Mark picked up, then try to move it back.
   **Expect:** refused; the order page shows Collected with every step done; the sale panel shows it was placed online, its pickup and where the receipt went.
5. Lose the order response and reload.
   **Expect:** the order resumes with one key.
6. Leave a ready order uncollected.
   **Expect:** one pickup reminder at 09:00 local.
7. Cancel a paid order from its page before preparation starts.
   **Expect:** refunded in full and the stock comes back; the page says what was refunded and drops the progress, pickup and texts toggle.

**Done when:** Online orders are paid, prepared and collected without a phone call, and stock drops once.

**Automated by**

- `SALE-E2E-03 (connect)`
- `SALE-E2E-12 (journeys)`
- `SALE-E2E-17 (stripe)`
- `STR-E22 (stripe)`
- `FLOW-03-A (journeys)`
- `FLOW-03-B (journeys)`
- `XB-E2E-10 (connect)`
- `NATIVE-SALE-01 (native-ios, native-android)`
- `connect: publicShop.e2e.ts › a client finds the shop from the landing page and fills a cart`
- `connect: publicShop.e2e.ts › the shop says tax is added when the business charges it`
- `connect: publicShop.e2e.ts › a business that doesn't charge tax never mentions it in the shop`
- `connect: publicShop.e2e.ts › the shop adds from the grid, changes quantities and checks out in steps`
- `connect: publicShop.e2e.ts › the shop's order panel folds into a bottom bar on a phone`
- `connect: publicShop.e2e.ts › an item's quantity stops at what is left of it`
- `connect: publicShop.e2e.ts › a paid confirmation comes back on checkout after a reload, while the shop opens on its catalog`
- `connect: publicOrder.e2e.ts › a canceled order says what was refunded and drops the progress, pickup and texts`
- `app-core: pos.board.test.ts › doesn't claim a text went to a client who turned texts off`
- `app-core: pos.board.test.ts › doesn't claim a text went to a client who has a number no text can reach`
- `backend: test_public_orders.py › test_an_uncollected_order_gets_one_reminder_text_at_nine_local`
- `backend: test_public_orders.py › test_ready_order_reminder_sent_once_and_respects_alert_choice`
- `backend: test_public_orders.py › test_cancel_order_refunds_once_and_releases_stock`

**Depends on:** Nothing

## 6. Invoice and get paid

Estimates become invoices, invoices are paid by link, saved card or by hand, and deposits are applied to the bill.

**Linear project:** [6. Invoice and get paid](https://linear.app/clientbridgeca/project/6-invoice-and-get-paid-60b52fcc26c0)

**Walk on staging:** Send an estimate, accept it from the link, turn it into an invoice with the visit's deposit applied, get it paid partly by hand and the rest by link, then print the receipt.

### Estimates to invoices (CB-33)

**Covers:** Estimate editor on web and mobile, Connect estimate page, convert, book from estimate
**Before you start:** Northlight Security (estimates with optional lines)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Write an estimate on a phone with an optional line and send it.
   **Expect:** the optional line stays out of the total; the preview shows the text; the client gets it once.
2. As the client, tick the optional line and accept.
   **Expect:** the same discounted total is accepted.
3. Convert it.
   **Expect:** one draft invoice with the accepted lines, discount and tax; the estimate and the invoice both show the discount.
4. Decline another estimate.
   **Expect:** it cannot be converted, and staff can still mark it accepted if the client changes their mind.
5. Lose the send response.
   **Expect:** the estimate reads unconfirmed, then sent, and texts once.
6. Book the job from the accepted estimate.
   **Expect:** the booking starts with the estimate's service and products, links to it, and the estimate books once.
7. Open the send preview, then cancel.
   **Expect:** the preview shows word for word the text the client gets, apart from the link's code, which is made when it is sent; cancelling sends nothing.
8. Convert an estimate the client hasn't answered, then answer it from the link that was open.
   **Expect:** the answer is refused, and the page says the estimate is now an invoice.

**Done when:** A quote becomes a bill without retyping anything.

**Automated by**

- `BILL-DOC-02 (web)`
- `BILL-DOC-20 (web)`
- `BILL-DOC-22 (web)`
- `BILL-DOC-25 (web)`
- `BILL-DOC-26 (web)`
- `DOC-E2E-06 (connect)`
- `FLOW-02-A (journeys)`
- `NATIVE-BILL-02 (native-ios, native-android)`
- `connect: publicEstimate.e2e.ts › a client reads an estimate and a receipt`
- `mobile: billing.yaml (walk, unregistered)`

**Depends on:** Nothing

### Invoices and payment links (CB-34)

**Covers:** Invoice editor and record payment on web and mobile, Connect pay and receipt pages, overdue sweep
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a client with a saved card

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect worker`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1.  Create an invoice from a completed booking and send it.
    **Expect:** the preview matches the text that arrives, except the pay link, which shows as … until sending creates it.
2.  Pay through the link in a private window with card 4242.
    **Expect:** Paid on web and phones, receipt texted.
3.  Pay another with a 3DS card, then close the challenge on a third.
    **Expect:** settles only after authentication; the closed one stays unpaid after reload.
4.  Open one invoice in two tabs; decline in the first, pay in both.
    **Expect:** one charge.
5.  Void an unpaid invoice; try to void one with a payment in progress.
    **Expect:** the second is refused.
6.  Leave an invoice past due.
    **Expect:** overdue on Today at 07:00 local; the reminder preview matches what is sent.
7.  Pay a sent invoice through the link with the declined card 4000 0000 0000 0002.
    **Expect:** the page says the card was declined, the client gets one payment-failed text and the invoice stays unpaid.
8.  Record $20 cash on a $50 invoice, then charge the rest to the saved card.
    **Expect:** Partial, then Paid.
9.  Record an e-Transfer and a cheque on two others.
    **Expect:** each shows its method on the receipt and in reports, and Today and the income report count each once.
10. Lose the response after recording cash and retry.
    **Expect:** one payment.
11. Open the send preview, then cancel.
    **Expect:** the preview shows word for word the text the client gets, apart from a draft's pay link (… until sending creates it), and cancelling sends nothing.

**Done when:** Invoices move from draft to paid or void with the right status everywhere, and every way a client actually pays is recorded once.

**Automated by**

- `BILL-DOC-01 (web)`
- `BILL-DOC-03 (web)`
- `BILL-DOC-04 (web)`
- `STRIPE-BROWSER-01 (stripe)`
- `STRIPE-BROWSER-02 (stripe)`
- `STRIPE-BROWSER-03 (stripe)`
- `STRIPE-BROWSER-04 (stripe)`
- `STRIPE-BROWSER-05 (stripe)`
- `STRIPE-BROWSER-06 (stripe)`
- `STR-E06 (stripe)`
- `connect: publicPay.e2e.ts › a client opens an invoice and sees how to pay it`
- `web: previews.e2e.ts › a reminder shows the message before it goes out, and cancelling sends nothing`
- `BILL-PILOT-01 (web)`
- `BILL-PILOT-02 (web)`
- `FLOW-02-B (journeys)`
- `web: sync.e2e.ts › a recorded payment holds the invoice until its new balance reaches this device`
- `BILL-DOC-23 (web)`
- `BILL-DOC-24 (web)`
- `STR-E21 (stripe)`
- `SCH-E2E-07 (journeys)`
- `connect: publicPay.e2e.ts › a paid or voided invoice says so at the top and asks for nothing`
- `NATIVE-BILL-03 (native-ios, native-android)`
- `STR-E33 (stripe)`
- `STR-E32 (stripe), Klarna`

**Depends on:** Nothing

### Printed and shared documents (CB-36)

**Covers:** Printed document view on web, share on mobile, Connect pages
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Print an invoice, an estimate and a receipt from web, and save each as a PDF from the print dialog.
   **Expect:** logo, address, GST/HST number, lines, taxes and totals match the record; a long invoice carries on to a second page with nothing cut off and no blank page at the end.
2. Print the same from their Connect pages.
   **Expect:** the same content and pages as on web.
3. Share the same from a phone.
   **Expect:** the client can open it.

**Done when:** Every printed document matches its record on every page. A separate PDF download isn't a launch requirement, since Save as PDF in the print dialog gives the client one, and that PDF is what the cases check.

**Automated by**

- `BILL-DOC-27 (web)`
- `DOC-E2E-14 (connect)`
- `NATIVE-BILL-04 (native-ios, native-android)`

**Depends on:** Nothing

### Deposits applied to the bill (CB-37)

**Covers:** Deposit on booking on web and mobile, invoice from booking, no-show and cancel paths, the manage link
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a service with a $25 fixed deposit (Setup > Services & products)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` and `make worker` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Book with a $25 deposit, collect it by card and invoice the visit.
   **Expect:** the draft already shows the $25 coming off and the balance left; once sent, the invoice's balance is reduced by $25 and the text asks for what is left.
2. Cancel an allowed booking with a paid deposit from its manage link.
   **Expect:** refunded in full.
3. Mark a deposit visit a no-show.
   **Expect:** the deposit is kept as revenue, and the visit's history still shows it paid.
4. Refund a deposit already applied to an issued invoice.
   **Expect:** the invoice reopens for that amount; its totals, print and pay page no longer show the deposit, and its history says it was refunded.
5. Cancel a visit with a paid deposit as staff.
   **Expect:** the dialog says the deposit is kept; it is booked as revenue and can still be refunded from Payments.
6. Send the invoice for a visit whose deposit is still unpaid, then pay the invoice in full.
   **Expect:** the visit and its manage link stop asking for the deposit.

**Done when:** Every deposit ends applied, refunded or kept, and the books agree.

**Automated by**

- `BILL-DOC-03 (web)`
- `BILL-DOC-28 (web)`
- `SCH-E2E-24 (journeys)`
- `FIN-DEPOSIT-04 (stripe)`
- `FIN-DEPOSIT-10 (stripe)`
- `FIN-DEPOSIT-14 (stripe)`
- `FIN-DEPOSIT-16 (stripe)`
- `STR-E04 (stripe)`
- `NATIVE-BILL-05 (native-ios, native-android)`
- `NATIVE-BILL-06 (stripe-native)`

**Depends on:** Nothing

## 7. Gift cards, packages and memberships

The business sells gift cards, packages and memberships, and each is used, renewed and expires with the right balance.

**Linear project:** [7. Gift cards, packages and memberships](https://linear.app/clientbridgeca/project/7-gift-cards-packages-and-memberships-9904eea0bce4)

**Walk on staging:** Sell a gift card, a package and a membership, redeem and use each at the desk, renew the membership once and let a package expire.

### Package, membership and gift card items (CB-15)

**Covers:** Item editor for entitlement kinds on web and mobile, Sales tiles
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Create a 5-visit package valid for a year.
   **Expect:** saved with its visits and validity; the editor shows the price per visit and the saving, and explains that each one sold is for one pet or shared by all the client's pets, chosen at the sale.
2. Create a monthly membership covering one service, with a 10% member perk on products.
   **Expect:** saved; reopening it explains that current members keep the price they joined at.
3. Create an open-amount gift card with suggested amounts.
   **Expect:** saved; selling a gift card offers its suggested amounts.
4. Open Sales.
   **Expect:** none shows as a cart tile; each opens its own checkout, which lists the new item.

**Done when:** Each entitlement kind can be set up without touching the database.

**Automated by**

- `ENT-E2E-04 (web)`
- `NATIVE-ENT-01 (native-ios, native-android)`

**Depends on:** Nothing

### Gift cards: sell and redeem (CB-38)

**Covers:** Gift cards on web and mobile, gift card checkout, redemption at the desk
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Sell a $100 gift card for cash to a recipient's mobile number.
   **Expect:** active with a code, and the recipient gets the code by text.
2. Sell one by card; first try a declined card, then a good one.
   **Expect:** the decline is shown at the desk and the client gets no text; the card is active only after the payment settles. Canceling at the card step voids the card.
3. Redeem $40, then try to spend $70.
   **Expect:** $60 remains; the overspend is refused in words that say only $60 is left.
4. Spend the rest exactly.
   **Expect:** balance $0 and spent; another spend is refused as spent.

**Done when:** Every gift card balance matches what was sold and spent.

**Automated by**

- `ENT-E2E-01 (web)`
- `ENT-E2E-05 (stripe)`
- `ENT-E2E-06 (web)`
- `NATIVE-ENT-02 (native-ios, native-android)`

**Depends on:** Nothing

### Packages: sell, use and expire (CB-39)

**Covers:** Package checkout, cover at the desk and on invoices, expiry job
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 (5-bath pack for one pet)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web worker`. Open web at [http://localhost:8700](http://localhost:8700). Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Sell a 5-visit package for one pet; use two visits.
   **Expect:** 3 remain.
2. Try to cover the sibling's visit.
   **Expect:** refused in words: the desk offers no Use package and says the package is for the other pet only.
3. Use the final session from two desks at once.
   **Expect:** settled once; the other desk says the package has no visits left, or, when both pressed on the same visit, that it is already covered.
4. Change the item's price after selling.
   **Expect:** the sold package keeps its benefits.
5. Run the expiry job on an expired package and an expired gift card.
   **Expect:** their unused balances move to revenue.

**Done when:** Every package balance matches what was sold and used, and expiry books the rest once.

**Automated by**

- `ENT-E2E-02 (web)`
- `ENT-E2E-03 (web)`
- `FLOW-07-A (journeys)`
- `FLOW-07-B (journeys)`
- `ENT-E2E-07 (web)`
- `NATIVE-ENT-03 (native-ios, native-android)`

**Depends on:** Nothing

### Memberships: renewals and failed payments (CB-40)

**Covers:** Membership checkout on web and mobile, Stripe subscriptions, client panel and wallet, renewal invoices, covered visits, archive and restore
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Stripe test clocks

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Start a monthly membership on a saved card from the client's wallet.
   **Expect:** it opens in a sheet; active with the first invoice Paid, named by the plan; the wallet says when it next charges; starting it again while it runs is refused in words.
2. Advance the test clock a month.
   **Expect:** the second invoice is Paid for the same amount, taxed at the registration in force for its period, named by the plan and Issued rather than sent; the plan's panel names the next charge with its tax.
3. Fail a renewal.
   **Expect:** past due; the record and the wallet say the payment failed instead of a next charge; exactly one notice per failed invoice.
4. Book a covered service.
   **Expect:** it is covered at the desk, and the staff member earns on what the period billed before tax.
5. Cancel, then sell the same membership again.
   **Expect:** the confirmation names the plan; the canceled one says it ended today; one active subscription.
6. Archive the client.
   **Expect:** the confirmation says memberships end with the period already paid; the record and the wallet say when it ends; it ends at period end with nothing more charged; restoring keeps it renewing.

**Done when:** Every membership balance matches what Stripe charged, and failures are told once.

**Automated by**

- `STR-E07 (stripe)`
- `ENT-E2E-08 (stripe)`
- `ENT-E2E-11 (stripe)`
- `ENT-E2E-10 (web)`
- `NATIVE-ENT-04 (native-ios, native-android)`
- `NATIVE-ENT-05 (stripe-native)`
- `backend: test_earnings.py › test_a_membership_covered_visit_earns_on_what_the_period_billed_before_tax`

**Depends on:** Nothing

## 8. Refunds and the books

Money goes back correctly, every figure agrees with Stripe and the bank, tax is filed and the team is paid.

**Linear project:** [8. Refunds and the books](https://linear.app/clientbridgeca/project/8-refunds-and-the-books-9f95738b3e99)

**Walk on staging:** Refund a sale paid partly by gift card, lose a test dispute, then check that Today, the reports, the payouts and the GST/HST return agree to the cent, and pay the team.

### Refunds and credit notes (CB-42)

**Covers:** Refund panel on web and mobile, credit notes, Stripe refunds
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Refund $10 of a $50 payment, then the rest.
   **Expect:** credit notes with exact tax, listed on the invoice and on the client's pay page; the confirmation stays on screen; invoice reads Refunded and its document is stamped Refunded; tax set aside drops.
2. Refund part of a desk sale from its sale panel, then the rest.
   **Expect:** stock returns once, on the final refund only.
3. Refund an unused package in full.
   **Expect:** cancelled on both devices and no longer usable.
4. Refund a gift card purchase from its own panel on the Gift cards page.
   **Expect:** it can no longer be redeemed.
5. Refund a paid groom after staff pay was paid.
   **Expect:** a clawback appears for the next run.
6. Refund in the Stripe dashboard.
   **Expect:** recorded in the app as the next credit note; a refund that later fails is reversed, reads as failed on the payment and shows in the bell, and the payment then says to pay the client back another way instead of offering a second refund.

**Done when:** Money, stock, entitlements and staff pay agree after every refund.

**Automated by**

- `REF-E2E-01 (web)`
- `SALE-E2E-10 (web)`
- `ENT-E2E-09 (web)`
- `FLOW-02-B (journeys)`
- `FLOW-03-B (journeys)`
- `FLOW-07-B (journeys)`
- `FIN-DEPOSIT-04 (stripe)`
- `STR-E23 (stripe)`
- `PAY-E2E-02 (web)`
- `NATIVE-REF-01 (native-ios, native-android)`
- `NATIVE-PAY-04 (stripe-native)`

**Depends on:** Nothing

### Disputes and chargebacks (CB-43)

**Covers:** Disputes in Payments, gift cards and packages on hold while their purchase is disputed, Stripe test disputes (answering a dispute is web only)
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. Open a test inquiry.
   **Expect:** the owner is emailed and managers' phones get a push, Today asks for an answer and opens it under Disputes; no money moves.
2. Make a part refund during the inquiry, then escalate it to a dispute and lose it.
   **Expect:** the refund, still on its way to the client, is canceled by the dispute: staff are told not to return the money another way and the client gets no text. The sale is unwound once and the document reads refunded.
3. Sell a gift card with the inquiry test card and spend part of it while the inquiry is open, then escalate the inquiry and lose the dispute.
   **Expect:** the card pays as usual during the inquiry; once it escalates the card reads On hold and is refused; the lost dispute takes back only what the card still holds, and the spent part is a loss.
4. Win a dispute.
   **Expect:** the funds come back and the dispute fee stays as Stripe keeps it; the document stays paid.
5. Try to refund a payment under dispute.
   **Expect:** refused.
6. Dispute the card purchase of a package and of a gift card, then try to use each.
   **Expect:** both read On hold with the reason, and using a session, redeeming the card or paying a sale with it is refused while the dispute is open; an inquiry alone holds nothing; a won dispute frees them with what they held, and a lost one cancels them.

**Done when:** Money and the client's entitlements agree after every dispute outcome.

**Automated by**

- `STR-E02 (stripe)`
- `STR-E03 (stripe)`
- `STR-E04 (stripe)`
- `STR-E24 (stripe)`
- `REF-E2E-02 (web)`
- `REF-E2E-03 (web)`
- `ENT-E2E-12 (web)`
- `NATIVE-REF-02 (native-ios, native-android)`
- `NATIVE-ENT-06 (native-ios, native-android)`
- `backend: test_payments_disputes.py › test_a_dispute_lost_after_it_canceled_a_refund_unwinds_the_sale_once`
- `backend: test_payments_disputes.py › test_an_open_dispute_is_not_counted_as_money_a_client_owes`

**Depends on:** Nothing

### Bookkeeper reports and exports (CB-45)

**Covers:** Payments > Reports on web and mobile, CSV downloads, bookkeeper ZIP
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 after a test week of sales, refunds and pay

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Run income, sales by item, GST/HST, PST, T4A, payouts and staff pay for this month, which holds the test week.
   **Expect:** totals match the sales and payments made; a refunded sale leaves the GST/HST and PST sales along with its tax.
2. Download each CSV and the bookkeeper ZIP and open them in a spreadsheet.
   **Expect:** the same cents as on screen, the income CSV included; an item or person named like a formula shows as text; the T4A file is named for its year; a period with no sales, payments, payouts or staff pay disables export, even when the year has T4A payees.
3. Run the reports from a laptop in another time zone.
   **Expect:** the same day boundaries, in the business zone.
4. As staff, open Reports.
   **Expect:** not available.

**Done when:** A bookkeeper can work from the downloads without questions.

**Automated by**

- `FIN-REPORT-01 (web)`
- `FIN-EXPORT-02 (web)`
- `FIN-REPORT-12 (web)`
- `NATIVE-REPORT-01 (native-ios, native-android)`

**To automate**

- `FIN-REPORT-13` in `apps/web/e2e/reports.e2e.ts`: A paid and a failed payout in the period show the same amounts and statuses in the payouts CSV and the bookkeeper ZIP. The cases above sell for cash, so their payouts CSV holds only its header.
- `NATIVE-REPORT-01` in `apps/mobile/e2e/reports.yaml` on iOS in CI. Pull requests run it on Android; the iOS lane runs by hand from the `native-ios` workflow on a self-hosted Mac.

**Depends on:** Nothing

### GST/HST returns (CB-46)

**Covers:** Payments > Tax returns on web and mobile
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 with a completed quarter. The seed records every return whose due date has passed, so locally seed the core businesses at noon on this quarter's first day, the filings lane's anchor (`cd backend && uv run python -m scripts.seed_demo --core --as-of 2026-10-01T12:00:00-07:00` for the October quarter), and run `make seed-core` afterwards. On staging, set Birchbark to file monthly in Setup > Sales tax so last month is the completed period, and set it back to quarterly afterwards.

**Where to test**

- **Local:** `make up migrate`, the core seed above, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Download the completed period's GST/HST CSV on web (the CSV is web only; the worksheet shows on both), then record its GST/HST return with input tax credits and a confirmation number.
   **Expect:** tax set aside, on Tax returns and on Today, drops by the GST/HST collected, the period leaves what is owed to the CRA, its GST/HST return shows in the history, and its PST stays due.
2. Record the same period again from a second tab or phone that opened the form before the first recorded it, and through the API for the whole period, a day range inside it and a range that overlaps it.
   **Expect:** refused with a message that the return was already recorded; the page refreshes and nothing posts.
3. Try to record the period in progress.
   **Expect:** neither web nor phone offers it before the period ends; through the API it is refused as not over yet, and so is a filing date inside the period.
4. Record the PST return, and through the API a PST return for part of a period followed by the rest of it.
   **Expect:** each return clears only its own tax; the part leaves the rest of the period due, and the worksheet covers only those days; the history shows the period's GST/HST and PST payments, the PST as one total, with every confirmation number.

**Done when:** Tax set aside always equals what is still owed, including tax dated into a period after its return was recorded, which lands in the period in progress while the sale keeps its day; a period with more refunded than collected files as a refund claim.

**Automated by**

- `FIN-RETURN-03 (filings)`
- `FIN-RETURN-13 (filings)`
- `NATIVE-RETURN-01 (native-ios, native-android)`

**Depends on:** Nothing

### Payouts and fee reconciliation (CB-47)

**Covers:** Payments > Payouts on web and mobile (bank details and the payout schedule are web only), Stripe dashboard, reconciliation job, admin drift
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 linked to the Stripe sandbox

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Run `make stripe-setup` once and keep `make stripe-listen` running for card steps.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Card steps use the Stripe sandbox; the demos are linked, so finish their sandbox onboarding under Getting paid first.

**QA steps**

1. After test payments, compare each fee to Stripe's dashboard.
   **Expect:** equal.
2. Change the automatic payout schedule.
   **Expect:** saved in Stripe; staff cannot.
3. Create a manual payout.
   **Expect:** in transit, left out of Deposited until paid, then under Bank deposits.
4. Page through payout history and a payout's contents.
   **Expect:** older pages load and return to newest.
5. Withhold a payment event and let the replay job apply it.
   **Expect:** no duplicate entries.
6. After the hourly reconciliation, open the admin drift page.
   **Expect:** no unexplained difference for the run.
7. Start a card payment at the desk and leave it, and open a pay link and leave it.
   **Expect:** the pay link's payment is cancelled after an hour and the desk one after a day, and both can still be paid again.

**Done when:** Our figures and Stripe's agree to the cent.

**By hand only**

- Changing the schedule inside Stripe's payouts component, which Stripe draws in its own frame; the cases prove the owner opens it with a session that allows schedule edits, staff can't, and STR-E08 sets and restores the schedule on the account.

**Before production**

- A real bank deposit arriving.

**Automated by**

- `STR-E01 (stripe)`
- `NATIVE-PAY-04 (stripe-native)`
- `web: payouts.e2e.ts › payment account entrypoints preserve navigation when payment tools are offline`
- `web: shell.e2e.ts › staff: payments, inbox and setup show only what staff can use`
- `STR-E08 (stripe)`
- `PAYOUT-E2E-01 (web)`
- `web: payouts.e2e.ts › payout history reaches older pages and returns to the newest page`
- `web: payouts.e2e.ts › payout contents paginate and clear when switching to a manual payout`
- `NATIVE-PAY-06 (native-stripe)`
- `STR-E25 (stripe)`
- `STR-E12 (stripe)`
- `OPS-E2E-10 (web)`
- `FLOW-10-A (journeys)`
- `SCH-E2E-17 (stripe)`
- `backend: test_payments_stale_intents.py › test_a_reaped_pay_link_and_desk_sale_can_each_be_paid_again`
- `backend: test_payments_connect.py › test_embedded_adapter_grants_only_requested_features`
- `backend: test_payments_connect.py › test_embedded_sessions_authorize_each_request`

**Depends on:** Nothing

### Staff pay and T4A (CB-48)

**Covers:** Payments > Staff pay and My pay on web and mobile, statements, T4A
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234 (Diego on commission)

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android.

**QA steps**

1. Set 40% on services and 10% on retail.
   **Expect:** saved per member.
2. A $100 groom and a $30 product.
   **Expect:** earnings $40 and $3.
3. Refund half the groom after paying it.
   **Expect:** a $20 clawback; the next pay settles it.
4. Approve and pay, undo the payment, pay again.
   **Expect:** the T4A counts the net once.
5. Pay everything done through yesterday.
   **Expect:** today's work waits.
6. Add a bonus adjustment.
   **Expect:** it shows in the run and the statement.
7. Sign in as the groomer.
   **Expect:** My pay shows the same rows and statements, read-only.

**Done when:** Earnings match the rates by hand and the T4A adds up.

**By hand only**

- Staff pay in the iPad's landscape tablet layout, with CB-60's iPad review. `NATIVE-PAY-05` runs on an iPad in portrait, which keeps the phone layout; in landscape the simulator's notification prompt covers the app before the flow starts.

**Automated by**

- `PAY-E2E-01 (web)`
- `PAY-E2E-02 (web)`
- `PAY-E2E-03 (web)`
- `PAY-E2E-05 (web)`
- `PAY-E2E-06 (web)`
- `NATIVE-PAY-05 (native-ios, native-android)`

**Depends on:** Nothing

## 9. Talk to clients

The business texts clients from one inbox, respects consent, and sends forms, contracts and review requests.

**Linear project:** [9. Talk to clients](https://linear.app/clientbridgeca/project/9-talk-to-clients-9c108b7b046b)

**Walk on staging:** Text a client and get the reply, broadcast to a tag that includes a STOP client, send a form and a contract before a visit, and ask for a review after it.

### Inbox: two-way texting (CB-49)

**Covers:** Inbox on web and mobile, Twilio inbound webhook, admin SMS number assignment (`POST /admin/v1/businesses/{id}/sms`)
**Before you start:** Staging with Stripe in test mode with Twilio; two businesses with their own numbers; a real phone

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Text a client and reply from their phone.
   **Expect:** the reply lands in the same thread on web and mobile.
2. Text the same phone from both businesses.
   **Expect:** each reply reaches only the business whose number it answers.
3. Send an unsigned or repeated inbound webhook.
   **Expect:** nothing changes.
4. Make the provider refuse a message, from the composer and from a client's empty conversation.
   **Expect:** the reason shows and the draft is kept; retry sends it once. A draft also waits while you move to another conversation and back, and a quick reply is added after typed words.
5. As staff, message a client.
   **Expect:** allowed; broadcasts and exports stay closed.
6. Make the SMS provider fail once on a send, then take another without confirming it.
   **Expect:** the first shows Sending, is retried and arrives once; the second says it couldn't be confirmed, keeps the draft and that warning while you move to another conversation and back, and isn't sent again on its own.
7. Text a new client from two devices at the same moment as they text in.
   **Expect:** one thread holds all three, and each text goes out once.
8. Reply with a picture, then STOP, then START, with the conversation open on web.
   **Expect:** the thread says the attachment can't be shown; the contact panel turns texts off and back on and keeps offers as Opted out.
9. Text from a business with no number, then assign it one.
   **Expect:** the send, and a broadcast, are refused with the reason and nothing is recorded; once assigned, texts leave from that number, and another business's number can't be taken.

**Done when:** No reply can reach the wrong business, and nothing is sent twice.

**Before production**

- A real handset reply through Twilio and carrier delivery, including a returning client's sign-in code.

**Automated by**

- `MSG-E2E-01 (web)`
- `MSG-E2E-02 (web)`
- `MSG-E2E-03 (web)`
- `MSG-E2E-10 (web)`
- `MSG-E2E-11 (web)`
- `MSG-E2E-13 (web)`
- `MSG-E2E-18 (web)`
- `MSG-E2E-22 (web)`
- `MSG-E2E-23 (web)`
- `MSG-E2E-25 (web)`
- `MSG-E2E-26 (web)`
- `MSG-E2E-27 (web)`
- `MSG-E2E-28 (web)`
- `NATIVE-MSG-04 (native-ios, native-android)`
- `NATIVE-MSG-05 (native-ios, native-android)`
- `mobile: messaging.yaml, messaging.navigation.yaml (walks, unregistered)`

**Depends on:** Nothing

### STOP and texting consent (CB-50)

**Covers:** Client record consent, inbound STOP and START, staff toggle, consent export
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web`. Open web at [http://localhost:8700](http://localhost:8700). Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Reply STOP from a client's phone.
   **Expect:** every device shows texts off for that client; queued notices to the number are not sent.
2. Turn texts back on from the staff toggle.
   **Expect:** refused until the number replies START; after the START, texts work again and offers stay off until the client agrees again.
3. Change the client's phone to another number.
   **Expect:** texts to the new number work; the old number stays stopped.
4. Record a no to offers for another client.
   **Expect:** shown on the record with the date.
5. Export consents.
   **Expect:** a CSV of every consent change with its date and the number it was for, oldest first per client; a STOP from a number no client holds is listed with no name.

**Done when:** A number that replied STOP can't be texted by the business, except what the law allows, until it replies START.

**Automated by**

- `FLOW-06-A (journeys)`
- `MSG-E2E-14 (journeys)`
- `MSG-E2E-15 (journeys)`
- `MSG-E2E-19 (web)`
- `NATIVE-MSG-01 (native-ios, native-android)`

**Depends on:** Nothing

### Broadcasts to consenting clients (CB-51)

**Covers:** Inbox > Broadcasts on web and mobile (the results table is web only), broadcast job
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Broadcast to a tag that includes a STOP client and a no-to-offers client.
   **Expect:** neither receives it; the rest do.
2. Check the audience count before sending.
   **Expect:** it excludes both.
3. Schedule one inside quiet hours.
   **Expect:** held until 09:00 local, and the confirmation says so.
4. Cancel a scheduled broadcast.
   **Expect:** nobody is messaged.
5. Try a broadcast on a business with no legal address, then on one with no texting number.
   **Expect:** refused with a reason.

**Done when:** An opted-out client never receives a broadcast.

**Automated by**

- `MSG-E2E-16 (web)`
- `MSG-E2E-20 (journeys)`
- `MSG-E2E-21 (journeys)`
- `MSG-E2E-24 (web)`
- `NATIVE-MSG-02 (native-ios, native-android)`
- `NATIVE-MSG-03 (native-ios, native-android)`
- `PLN-E2E-03 (web)`
- `backend: test_messaging_broadcasts.py › test_a_stop_after_the_audience_is_chosen_skips_that_recipient`

**Depends on:** Nothing

### Intake forms (CB-53)

**Covers:** Forms on web and mobile, Connect form page, intake job
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect worker`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Build a form with text, choice and a file upload on mobile.
   **Expect:** saved and shown on web.
2. Book as a new client.
   **Expect:** the form is texted by the intake job once.
3. Fill it on a phone with a PDF and an oversized file.
   **Expect:** the PDF uploads; the oversized file is refused.
4. Submit twice, then again from a second tab.
   **Expect:** one response, with consent recorded; the second tab shows it sent.
5. Edit the form while the client has it open.
   **Expect:** their answers keep the questions they saw; the next send asks the new ones.
6. Open the answers on web and mobile.
   **Expect:** on the client's record, with the attached file opening and the name they signed with.

**Done when:** The business has every new client's answers before the visit.

**Before production**

- A real intake text from the business's Twilio number arriving on a phone, with the form opening from its link.

**Automated by**

- `DOC-E2E-01 (connect)`
- `DOC-E2E-08 (connect)`
- `DOC-E2E-09 (journeys)`
- `DOC-E2E-10 (connect)`
- `DOC-E2E-11 (journeys)`
- `FLOW-05-B (journeys)`
- `NATIVE-DOC-01 (native-ios, native-android)`
- `connect: publicForm.e2e.ts › a client starts a form and a contract`
- `mobile: messaging.yaml (form editor walk, unregistered)`

**To automate**

- `DOC-E2E-12` in `apps/web/e2e/journeys/documents.journey.ts`: A form built in the phone's editor opens on web with the same questions. DOC-E2E-11 posts the editor's request from the web lane, and NATIVE-DOC-01 checks the questions a client receives.
- `NATIVE-DOC-02` in `apps/mobile/e2e/forms.yaml`: The file a client attached opens on the phone and shows the PDF. NATIVE-DOC-01 checks only that Open file leaves the app and the answers are still open on return.

**Depends on:** Nothing

### Contracts and signatures (CB-54)

**Covers:** Contracts on web and mobile, Connect contract page
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and Connect at `book.`, `shop.`, `pay.` and `<slug>.staging.clientbridge.ca`, with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Write a contract, send it and sign it with a typed name on a phone.
   **Expect:** signature, time and IP kept with the text as signed; saving, sending or resending again after a lost answer makes one contract, one request and one text each.
2. Sign another by drawing, clear and redraw.
   **Expect:** only the final stroke is kept.
3. Decline one, then try to sign it from a stale tab.
   **Expect:** declining asks first; the stale tab is refused and shows the decline, which the business sees dated when it happened.
4. Publish new terms while a contract is open.
   **Expect:** the client is told the terms changed and must review and consent again; earlier signatures keep their version, which their row names.
5. Print or share a signed copy.
   **Expect:** web prints the copy, or saves it as a PDF, titled with the contract and signer; the phone shares it as text; both carry the text as signed with its time, IP address, method, version and reference.

**Done when:** A signed contract can be produced on request with its version, time and IP.

**Automated by**

- `DOC-E2E-02 (connect)`
- `DOC-E2E-03 (connect)`
- `DOC-E2E-04 (connect)`
- `DOC-E2E-05 (connect)`
- `FLOW-05-A (journeys)`
- `DOC-E2E-12 (journeys)`
- `DOC-E2E-13 (journeys)`
- `NATIVE-DOC-02 (native-ios, native-android)`

**Depends on:** Nothing

### Google review requests (CB-55)

**Covers:** Inbox > Reviews on web and mobile, review request job, Google Business Profile connection
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a Google review link; after Google approval, a test Business Profile

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile worker`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Texts land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc. The Google review link waits on Business Profile API access.

**QA steps**

1. Save the Google review link.
   **Expect:** requests are allowed only with a link and for managers.
2. Request a review after a completed visit.
   **Expect:** the text links straight to Google and the history shows the client and booking.
3. Request again for the same booking.
   **Expect:** refused; the job asks each client at most once in 30 days.
4. Open Reviews without a connection.
   **Expect:** the unavailable, unlinked and empty states read clearly.
5. After Google approval, connect a profile, read reviews and reply.
   **Expect:** the reply appears on Google.

**Done when:** Clients get neutral invitations straight to Google, and the owner can reply once Google approves access.

**Before production**

- Real Google OAuth and replies, blocked on Business Profile API approval.

**Automated by**

- `web: shell.e2e.ts › Google Reviews distinguishes unavailable, unlinked and empty profiles`

**To automate**

- `REV-E2E-01` in `apps/web/e2e/reviews.e2e.ts`: Manual invitation, duplicate booking refused, history.
- `REV-E2E-02` in `apps/web/e2e/reviews.e2e.ts`: Connect and select a profile against a recording Google fake.

**Depends on:** Nothing

## 10. Work anywhere

Staff run their day on any phone, tablet or browser tab, online or not, and every device agrees.

**Linear project:** [10. Work anywhere](https://linear.app/clientbridgeca/project/10-work-anywhere-d78e4046f5ab)

**Walk on staging:** Run part of a day on a phone and a tablet with the network off for an hour and web open in two tabs, and see every device agree, with a push for each new booking.

### Offline mode and reconnect (CB-56)

**Covers:** Web production build with its service worker, mobile release build
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; a release build on a phone; a production web build

**Where to test**

- **Local:** `make up migrate seed`, then `make up-app` for the production web build with its service worker at [http://localhost:8751](http://localhost:8751). Mobile needs a release build.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and the staging app.

**QA steps**

1. Open the web app offline after a visit.
   **Expect:** the shell and replica load.
2. Edit hours offline, close the tab, reopen online.
   **Expect:** the week replays once.
3. Try an online-only action offline (a refund).
   **Expect:** the app says a connection is needed.
4. Let the session expire while offline, then reconnect.
   **Expect:** asked to sign in; the unsent week is kept.
5. Relaunch the phone app with no server reachable.
   **Expect:** Today and a client record open from the device.

**Done when:** Nothing written offline is lost or sent twice, and the app is honest about what needs a connection.

**By hand only**

- Airplane mode on a real phone (the lane cuts services instead).

**Automated by**

- `OFF-E2E-01 (web)`
- `OFF-E2E-04 (web)`
- `XB-E2E-05 (web)`
- `FLOW-09-A (journeys)`
- `NATIVE-IOS-02 (native-ios, native-android)`
- `SYN-E2E-27 (sync)`

**To automate**

- `NATIVE-OFF-01` in `apps/mobile/e2e/offline.hours.yaml`: Edit hours offline on the phone and see them reach web after reconnect (register the flow).
- `OFF-E2E-05` in `apps/web/e2e/offline.e2e.ts`: A browser closed mid-write, with no clean shutdown, reopens with its outbox intact and sends it once.
- `NATIVE-OFF-02` in `apps/mobile/e2e/offline.yaml`: On iOS, the replica is ready right after the first sync; today it isn't in most runs, so the flow waits.
- `XB-E2E-05` and `OFF-E2E-01` in WebKit: both run in Chromium and Firefox, and WebKit leaves them out (`@no-webkit`) because Playwright's WebKit can't load a service-worker page offline. Lift the exclusion once it can.

**Depends on:** Nothing

### Multi-tab and multi-device sync (CB-57)

**Covers:** Web tabs on OPFS and IndexedDB, sign-out, account switch, sync health and debug panel
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Chrome, Safari and Firefox

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web`. Open web at [http://localhost:8700](http://localhost:8700).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins.

**QA steps**

1. Open three tabs, close the one syncing.
   **Expect:** another takes over; all stay current.
2. Sign out in one tab.
   **Expect:** every tab stops; the replica files are removed once both close.
3. Sign in as another account on the same browser.
   **Expect:** a new replica; nothing from the first account.
4. Use a private window.
   **Expect:** the replica lives in IndexedDB and reopens after reload.
5. Fill storage past quota.
   **Expect:** the app says storage is full.
6. Make the same change on web and a phone at once.
   **Expect:** both end the same.

**Done when:** Every tab and device shows the same data, and an account's data never leaks to the next account.

**By hand only**

- Sync health and the debug panel are read by eye.

**Automated by**

- `SYN-E2E-20 (sync)`
- `SYN-E2E-21 (sync)`
- `SYN-E2E-22 (sync)`
- `SYN-E2E-23 (sync)`
- `SYN-E2E-26 (sync)`
- `SYN-E2E-28 (sync)`
- `SYN-E2E-29 (sync)`
- `SYN-E2E-31 (sync)`
- `SYN-E2E-32 (sync)`
- `SYN-E2E-33 (sync)`
- `XB-E2E-17 (web)`
- `XB-E2E-20 (web)`
- `XB-E2E-21 (web)`
- `sync: lifecycle.e2e.ts and storage.e2e.ts (unregistered tests)`

**Depends on:** Nothing

### Staff push notifications (CB-59)

**Covers:** Push registration on phones, the pushes for online bookings, requests, cancels and client messages and what tapping each opens, the notifications feed on web and mobile
**Before you start:** Staging with Stripe in test mode; the staging app on an iPhone and an Android phone; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-connect dev-mobile`. The web feed is at [http://localhost:8700](http://localhost:8700). Real pushes need a development build on a real phone; the native lane hands the app's queued pushes to the simulator or emulator itself.
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca) and the staging app on real phones.

**QA steps**

1. Book online with Diego, as a new client and as a returning one.
   **Expect:** the visit's member, the owner and the admin get a push that sounds and shows as a banner, with who booked what and when; Priya's phone gets none. A new client's reads as a booking request, and one with a deposit comes once the deposit is paid. Tapped, it opens the visit. Cancelling from the client's link sends the same phones a push with who cancelled what and when, which opens the Schedule, and cancelling from the app sends none.
2. Send a Connect message, first from a client with no conversation while the app is closed, then again with it in the background.
   **Expect:** every member's phone gets a push that opens that client's conversation when tapped.
3. Open the notifications feed on web and mobile.
   **Expect:** the same items, each opening its own visit or conversation. Opening one, or Mark all read, marks them read on every device signed in as that member, also after a reload; read offline, they reach the others once it reconnects. A colleague's bell, and the same member's in another business, stay as they were. A place on a class waitlist is not listed as a booking, while a class request stays listed once canceled.
4. Sign out on one phone, and change the password on web so the other shows Sign in.
   **Expect:** neither gets another push, the second even if it's never opened after the change or is relaunched at Sign in, and signing in again brings them back. Refuse notifications, then allow them in the phone's settings and return to the app: pushes start without reopening it.
5. Take a payment at the desk, then pay for an online order.
   **Expect:** the payment's push goes to the owner and the admin only; the order's goes to everyone, with no price, and opens the orders board.
6. As a member of two businesses, open one on the phone and message the other from Connect.
   **Expect:** the push names the other business, and tapping it switches to that business and opens the conversation, with the app in the background or closed. Once removed from it, the phone gets no more of its pushes.

**Done when:** Staff hear about new bookings and messages on their phones.

**Before production**

- Real APNs and FCM delivery with production credentials.

**Automated by**

- `PUSH-E2E-01 (journeys)`
- `NATIVE-PUSH-01 (native-ios, native-android)`
- `NATIVE-PUSH-02 (native-ios, native-android)`
- `NATIVE-PUSH-03 (native-ios, native-android)`
- `backend: test_notifications_push.py`
- `backend: test_notifications_read.py`
- `mobile: src/lib/push.test.ts`

**Depends on:** Nothing

### Mobile app on phones, tablets and screen readers (CB-60)

**Covers:** Every mobile screen on phones and tablets, screen readers
**Before you start:** Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; the staging app

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-mobile` on iPhone, Android and iPad simulators. Screen readers need real devices.
- **Staging:** The staging app on real phones and an iPad, with VoiceOver and TalkBack.

**QA steps**

1. Walk Today, Schedule, Clients, Payments, Inbox and Setup on an iPhone and an Android phone, as owner and as staff.
   **Expect:** each screen fits the phone and shows what that role sees on web.
2. Open a client record and edit it on iPhone.
   **Expect:** the editor opens and saves (the known iOS regression in `regressions/client-editor.yaml` stays fixed).
3. Do the same on an iPad.
   **Expect:** the full-screen tablet layout with records opening in place.
4. Book a visit and take a sale with VoiceOver on, then with TalkBack.
   **Expect:** every control is announced by name and can be reached.

**Done when:** Staff can run their whole day on a supported phone or tablet, with or without a screen reader.

**By hand only**

- iPad layout review.
- Screen-reader pass with VoiceOver and TalkBack.
- iOS native runs are local only.

**Automated by**

- `NATIVE-CRM-01 (native-ios, native-android)`
- `NATIVE-IOS-01 (native-ios, native-android)`
- `mobile: today.yaml, setup.yaml, payments.yaml, messaging.yaml, clients.record.yaml, staff.yaml, billing.yaml (walks, unregistered)`

**To automate**

- `NATIVE-CRM-02` in `apps/mobile/e2e/clients.record.yaml`: Fix and fold `regressions/client-editor.yaml` into the default suite.

**Depends on:** Nothing

## 11. Platform and launch

The surfaces around the product: the platform admin console, the marketing site and a full business day end to end.

**Linear project:** [11. Platform and launch](https://linear.app/clientbridgeca/project/11-platform-and-launch-748a330808f9)

**Walk on staging:** No walk of its own: CB-68 runs a full business day once the product epics are done.

### Admin console (CB-65)

**Covers:** Admin app pages and `/v1/admin`
**Before you start:** An operator account; a non-operator account

**Where to test**

- **Local:** `make up migrate seed`, then `make configure-demo-admin`, restart `make dev-api` and run `make dev-admin`. Open [http://localhost:8711](http://localhost:8711) as hannah@birchbark.example.
- **Staging:** [https://admin.staging.clientbridge.ca](https://admin.staging.clientbridge.ca) as naib@clientbridge.ca or raul@clientbridge.ca, the staging stack's platform admins. To add one, see Platform admins in the operations doc.

**QA steps**

1. Open the console as a non-operator and as an operator.
   **Expect:** only the operator gets in; pages are not cached.
2. Unverify the operator's email.
   **Expect:** they lose the console on the next check.
3. Search businesses, people and payments; open a payment.
   **Expect:** its ledger and activity show.
4. Change a business's edition.
   **Expect:** the owner's app follows; the plan does not change.
5. Assign and retire an SMS number.
   **Expect:** inbound texts follow the assignment.
6. Acknowledge a drift finding and send an email sample.
   **Expect:** recorded once.

**Done when:** Operators can find and fix what they need, and nobody else can.

**Automated by**

- `OPS-E2E-01 (web)`
- `OPS-E2E-02 (web)`
- `OPS-E2E-03 (web)`
- `FLOW-10-A (journeys)`

**To automate**

- `OPS-E2E-08` in `apps/web/e2e/admin.e2e.ts`: SMS number assignment and retirement.
- `OPS-E2E-09` in `apps/web/e2e/admin.e2e.ts`: Drift acknowledge and email sample replay.

**Depends on:** Nothing

### Marketing site (CB-66)

**Covers:** Marketing site pages, contact form, waitlist build
**Before you start:** The built site on staging

**Where to test**

- **Local:** `make dev-site` at [http://localhost:8710](http://localhost:8710), and `make build-site` for the static build.
- **Staging:** [https://staging.clientbridge.ca](https://staging.clientbridge.ca), which robots.txt keeps out of search.

**QA steps**

1. Search the built site for placeholders.
   **Expect:** none, including legal pages.
2. Walk each trade page against the app.
   **Expect:** every claim holds.
3. Send the contact form, then a bot post.
   **Expect:** the team gets one email; the bot post is dropped.
4. Open each demo link.
   **Expect:** the seeded business page opens.
5. From the live site, Start free.
   **Expect:** `/signup` creates an account; Sign in reaches the app.

**Done when:** The live site makes no claim the product can't back, and every link works.

**By hand only**

- Legal review of the privacy policy and terms.
- Claim-by-claim review against the product.

**Automated by**

- `OPS-E2E-04 (connect)`
- `OPS-E2E-05 (connect)`
- `site CI: content, link, accessibility and Lighthouse checks (`make test-site`)`

**To automate**

- `OPS-E2E-10` in `apps/connect/e2e/site.e2e.ts`: Start free and Sign in links reach `/signup` and the app.

**Depends on:** Nothing

### App Store and Google Play release (CB-70)

**Covers:** The mobile app's release on the App Store and Google Play: account deletion in the app, Sign in with Apple, the store reviewer account, the privacy labels and Data safety form, Tap to Pay on the store build, and the accounts, signing and push setup a release needs
**Before you start:** The Apple Developer Program membership for ClientBridge Inc. (it needs a D-U-N-S number first) and a Google Play organization account, each set up as described under Before the first store release in the operations doc. Account deletion and Sign in with Apple are not built yet, so this ticket includes building them.

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile`. Open web at [http://localhost:8700](http://localhost:8700) and mobile in the iOS simulator. Email lands in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), with the same logins. Mobile: the staging app, from TestFlight on iOS or its Expo build page on Android, then the store builds once they exist. Mail to the demo's `.example` addresses isn't sent, so use an address you can read.

**QA steps**

1. Sign in with Apple on an iPhone, once as a new owner and once with the email of an existing owner.
   **Expect:** the new owner reaches onboarding and the existing owner reaches their business, as Google sign-in does.
2. Delete an account from the app, as a staff member and as an owner.
   **Expect:** the app says what deleting removes and asks to confirm; the account can no longer sign in on any device.
3. Decide what deleting a business's only owner does to the business and its clients' records.
   **Expect:** a written decision on this ticket, and step 2 follows it.
4. Install each store build fresh and sign in with the store reviewer account.
   **Expect:** it opens a demo business with bookings, clients and payments in Stripe test mode, so a reviewer can try every screen without moving real money.
5. Compare the App Store privacy labels and Play's Data safety form with what the app collects and sends.
   **Expect:** they match, including photos, contacts the business enters and payment details handled by Stripe.
6. Take a Tap to Pay payment on an iPhone running the store build.
   **Expect:** Apple's "How to Tap" screen shows before the first payment, and the payment goes through.
7. Send a push to a phone running the store build.
   **Expect:** it arrives, sent with a push-only Expo token.
8. Decide whether the first release needs a minimum supported app version, which would refuse requests from an older build and ask it to update.
   **Expect:** a written decision on this ticket.
9. Submit both builds for review.
   **Expect:** Apple and Google approve them.

**Done when:** Both stores have approved the app, and a reviewer can sign in, try it and delete the account without help.

**Before production**

- Store review, the store accounts and listings, and Sign in with Apple, which needs a real Apple ID.

**Automated by**

- No e2e case yet

**To automate**

- `NATIVE-AUTH-04` in `apps/mobile/e2e/auth.delete.yaml`: Delete an account from the app and check it can no longer sign in.

**Depends on:** Nothing

### Full business day on staging (CB-68)

**Covers:** Everything, on staging with the staging app
**Before you start:** Staging with Stripe in test mode; Birchbark Pet Studio (BC, pets): owner hannah@birchbark.example, admin admin@birchbark.example, staff priya@birchbark.example and diego@birchbark.example, password demo1234; Chrome and Safari on a laptop; one iPhone and one Android phone with the staging app

**Where to test**

- **Local:** `make up migrate seed`, then `make dev-api dev-web dev-mobile dev-connect worker`. Open web at [http://localhost:8700](http://localhost:8700), mobile in the iOS simulator and Connect at `book.`, `shop.`, `pay.` and `<slug>.localhost:8709`. Texts and email land in Mailpit at [http://localhost:8715](http://localhost:8715).
- **Staging:** [https://app.staging.clientbridge.ca](https://app.staging.clientbridge.ca), the Connect pages on `staging.clientbridge.ca` and the staging app. Texts to demo clients show as sent and go nowhere; for real texts, assign the business a staging Twilio number with the admin command in the operations doc.

**QA steps**

1. Owner day on web: schedule, a walk-in, two invoices paid by link and saved card, a gift card and a package, one refund.
   **Expect:** no errors; statuses right.
2. Staff day on iPhone, then Android: own bookings, move one, add a note, collect a deposit, a Tap to Pay sale.
   **Expect:** matches web.
3. Client side on a phone: book with a deposit, fill a form, sign a contract, pay an invoice, order from the shop.
   **Expect:** each reaches staff.
4. Money: Today, income, GST/HST, staff pay and Stripe's balance.
   **Expect:** agree to the cent.
5. Sync: the same change on web and a phone at once, and offline hours.
   **Expect:** the same everywhere.

**Done when:** Every step passes on staging with the staging app and no launch-blocking bug is open.

**By hand only**

- The whole day is run by a person.

**Automated by**

- No e2e case yet

**Depends on:** Nothing

---

## After launch

Not tracked in Linear. These are pulled in by demand once the launch tickets pass.

- **Growth and commerce:** multiple locations per business (needs a location model), loyalty and rewards,
  online gift card purchase and balance check.
- **Buy now, pay later:** Affirm, Afterpay and Klarna as Stripe payment methods on each connected
  account, offered in the same Payment Element as cards and Link on our direct-charge PaymentIntents,
  once a business turns them on and Stripe activates the capabilities. Confirm current Canadian
  availability and fees in the Stripe docs first; provider fees are higher than card fees, so the
  platform fee for these methods needs a decision.
- **Platform and scale:** a public developer API with keys and outbound webhooks (`webhooks` is inbound
  only), custom permissions (`contractor` has staff permissions
  today), suspending or offboarding a business through `businesses.status`.
- **Feature depth:** membership pause, trial and plan change, package sessions used automatically on
  booking, a cancellation policy with a late-cancel fee, configurable reminders, Google and iCal calendar
  sync, per-staff and travel buffers, conditional form fields, countersigning and a drawn signature, paying
  one sale with a gift card and a second method (split tender), and a visit booked from an estimate keeping
  the estimate's quoted service price and document discount (today only its products keep their quoted
  price).
- **Scheduling depth:** recurrences generated on a rolling window with an identity per occurrence and
  skipped dates; slots that keep their local wall time and are re-anchored when a zone's rules change; class
  timetables booked as sessions with a capacity per series; and the rest of the hours model (split days,
  hours that end after midnight, buffers inside hours). The October design for each is in git history at
  `.docs/executions/scheduling/design.md` (commit 7122d26c).
- **Tax and reporting depth:** place of supply by client province, tax-inclusive pricing, compound tax,
  expenses and input tax credits for net profit, real T4A slips and e-filing, client statements, dunning
  and subscription retry.
- **Auth provider independence:** the backend and the deployed names already treat Kratos as one
  implementation of the auth service, but app-core's auth hooks (`domain/auth.ts`) read Kratos's flow
  shapes: node names such as `totp_qr` and `lookup_secret_codes`, request bodies such as
  `{method: "password", identifier}`, and catalog keys by Kratos message id (`auth.flowMessages.<id>`).
  Replacing Kratos today means rewriting those hooks. The fix is an intent-level `IdentityLike` (sign in,
  sign up, send and verify a code, second factor, Google, password change, TOTP and backup codes,
  passkeys) returning our own results and error codes, with the Kratos mapping kept in the api-client's
  `identity.ts`, so a new provider is a new adapter and the hooks, screens and catalog stay.
- **Platform hygiene:** retention and PII purge, metrics and tracing, blue-green deploys and rollback, more than one currency (CAD is fixed
  on create), a decision on `clients.custom_fields`, a version check so an edit made against stale data is refused instead of
  overwriting a newer one, and an append-only trigger on `audits` like the one on ledger `entries`.
  Two indexes wait for measured evidence and a schema proposal: `booking_id` lookups, and the cross-tenant
  indexes the jobs scan, once production EXPLAIN plans show the need.
- **Sync follow-ups:** SQL pagination and search for the mobile Inbox once threads grow; window the money tables with balances, lifetime value and old invoice status
  served by the API, because at 50k clients the ledger screens take 3 to 12 seconds on a device;
  native resume; sanitized sync diagnostics and retention; whether the hours
  editor can express "no hours set"; an offline check on iOS, which the simulator cannot do per app.
- **A second language:** the catalogs, formatter and gates are in place with English only (see
  _Locale and time zones_ in the architecture doc). Adding French needs the translated catalog files,
  locale columns on businesses, users and clients (a schema change), the bodies of `activeLocale()` and
  `locale_for(...)`, language pickers, the device language through `expo-localization`, `/fr` routes and
  `hreflang` on the site, a per-locale prerender of the site (its content reads the catalog at import),
  Stripe's `locale` parameter, translated store listings, and a decision on whether a sent document keeps
  its language. Known gap to close then: the `no-composed-copy` rule cannot see text placed side by side in
  JSX. The localization
  audit of 2026-10-11 found more work that French needs:
  - A missing translation shows the raw key on both sides: `locale.ts` falls back to the key and
    `core/locale.py` passes the key to gettext. Both need a fallback chain to English before a partial
    catalog ships, and `gen-strings` needs the same ICU, `args` and missing-key checks for a translated
    file that it runs on `en-CA.json`.
  - Quebec's Charter of the French Language (as amended by Bill 96) applies to Quebec businesses, and
    contracts of adhesion must be offered in French first. Services, policies, descriptions and contract
    and form bodies are single text fields today, so supporting French and English versions of
    business-written content is a product and schema decision, not catalog work.
  - Almost every `locale_for(...)` call in `services/notifications.py` passes only the business, and one
    locale serves the client's text and the staff push for the same event. Separate client and
    staff languages need the builders' signatures to change, not only the body of `locale_for`. Connect
    does not read `navigator.languages`, nothing records a visitor's language when they book, and gift card
    recipients have no locale source.
  - Some English is written into data: the fallback invoice line "Visit" (`services/billing.py`) and the
    Stripe subscription product name, which is cached per item through `stripe_price_id`.
  - Search and sorting do not fold accents. Only the client directory search does; the command palette,
    Inbox, the booking picker and about 15 other searches use a plain lowercase match, and about 20 replica
    queries sort with SQLite `COLLATE NOCASE`, which folds ASCII only, so "Élise" sorts after "Zoé".
    `localeCompare` is called without the active locale, and Postgres has no `unaccent`.
  - Smaller items: the mobile polyfills load English Intl data only; the frontend ICU JSON and the backend
    `.po` catalog need one translation workflow and tool, and French plural rules need tests on both sides;
    `parseCents("12,50")` in English reads $1,250.00; SMS with French accents fall outside GSM-7 and cost
    more segments; the legal pages are placeholders.

### Connect, the client experience

Connect is the client-facing layer: booking, pay, shop, forms, contracts and a per-business
landing page, as a lean PowerSync-free app that can be embedded through `embed.js`. Still to come:

- **A signed-in client portal across businesses.** A new customer identity (magic link or one-time code)
  linked to each business's `clients` row through a claim flow, with reads across a customer's businesses
  (appointments, invoices, saved cards, balances, messages) and client actions (rebook, pay, reply). The
  booking and payment logic is already shared. The risk is a wrongly linked account showing one customer's
  data to another business, so we would start with a single business and add cross-business linking after.
- **Richer pages and white-label:** a real slot calendar, a multi-item cart, installable PWA, custom
  domains with host-based business lookup.
- **Business pages that preview and index:** Connect renders in the browser, so a shared `<slug>.D` link
  previews as Clientbridge in messages and search, and `robots.txt` disallows every Connect host. Serving
  each business page's title, description, logo and canonical link in its HTML would let link previews and
  production search show the business.
- **Public edge hardening:** bot protection on booking and pay requests, token expiry and a per-business
  `frame-ancestors` policy for embeds.
