# Keep Hermes patches in place

A few T3 Code features need changes to Hermes itself that Hermes has not shipped yet. T3 Code
carries those changes as patches, and **Settings → Hermes** shows whether your Hermes has each one.
On mobile, open **Settings → Hermes → Patches**.

On web and desktop with several environments running Hermes, the page shows each patch on all of them, and **Apply**
and **Remove** act everywhere the patch fits. Choose one environment at the top of the page to see
only its checkout.

Each patch shows one of three states:

- **Applied**: your Hermes has the change.
- **Not applied**: it fits your Hermes. **Apply** adds it.
- **Doesn't apply**: it doesn't fit your Hermes as it is. The page says why:
  - **Hermes is older than this patch**: update Hermes, then it applies.
  - **Waiting for a T3 Code update**: Hermes has moved past the patch. A later T3 Code release
    brings a version that fits.
  - **Local changes in the files this patch touches**: you have uncommitted edits where the patch
    goes. Commit or discard them in the Hermes checkout first.
  - **Builds on patches listed before it**: apply those first, or use **Apply all**.

**Apply all**, at the top of the list, applies every patch that fits, one after another, and stops
at the first one that fails. **Remove** takes an applied patch back out. Applying or removing
affects new Hermes sessions; a chat that is already running keeps the Hermes it started with.

The Hermes gateway, which serves messaging platforms, scheduled tasks, and webhooks, keeps running
the code it started with. When it started before your latest patch change, the page says so and
offers **Restart gateway**. Apply or remove everything you want first, then restart once: the
gateway finishes the chats, tasks, and webhook runs it is working on before it restarts. A gateway
started with `hermes gateway run` in a terminal does not run as a service, so restart it there.

## When patches go missing

Hermes can lose its patches without T3 Code being involved, for example when `hermes update` runs in
a terminal and cannot put them back. T3 Code then says so in your Hermes chats, on every app, and
names what is limited. **Apply patches** puts them all back and restarts the gateway once it has
finished its current work. If the patches need a newer Hermes, the button is **Update Hermes**
instead. T3 Code never changes the checkout on its own, and applying patches keeps your own edits: a
patch that clashes with them is left out. When **Update Hermes** runs instead, Hermes carries your
edits over (or stashes or discards them) as described in [Update Hermes](#update-hermes).

If T3 Code cannot write to the checkout, because a folder is read-only or the disk is full, it puts
every file back as it was and says what stopped it. Fix that, then try again. If a file could not be put
back, the message names the folder that holds the originals: copy its contents into the checkout first.

It leaves out patches you removed, and two that only some setups want (**Central SSH execution**
and **Session reset policy**) unless you had applied them. **Don't show again** counts as removing
the patches it named; apply them here if you change your mind.

## Update Hermes

When a patch is waiting on a newer Hermes, the page offers **Update Hermes**. It removes T3 Code's
applied patches, updates Hermes, then puts back each one using the version that fits the new
Hermes. Afterwards the page says what was reapplied and what is now waiting for a T3 Code update. If
the update fails, the patches you had are put back. Updating Hermes from its provider card in
Settings does the same.

An update does not start while a Hermes turn is running in T3 Code: finish or stop the turn, then try
again. Once started it goes on even if you close the app, and ends by restarting a gateway that runs
as a service. Messages you send to Hermes meanwhile wait up to a minute for the gateway to come back;
if the restart takes longer, a session started while the gateway is stopping can fail and need a
retry.

Most updates take about a minute. T3 Code falls back to Hermes's own full update, which takes a few
minutes and says why, when it cannot take the short way: on Windows, on a Hermes channel other than
`stable`, in a shallow clone, with your own edits in the checkout, or with the Hermes desktop app
built from it.

Uncommitted edits of your own in the checkout are carried over the update. When an edit no longer
fits the new Hermes, Hermes keeps it in a git stash and the result names that stash, so you can
bring it back with `git stash apply`. If you set Hermes's `updates.non_interactive_local_changes` to
`discard`, Hermes drops those edits instead.

## Things to know

- Patches need Hermes installed from a git checkout, the same kind of install that can update
  itself. Package-manager and container installs show why the page has nothing to do.
- Running `hermes update` yourself parks applied patches in a git stash and puts them back. When
  that restore conflicts, Hermes leaves them in the stash and T3 Code offers to
  [apply them again](#when-patches-go-missing). If an update leaves a patch no longer fitting, the
  page shows it as **Doesn't apply** rather than failing the update.
