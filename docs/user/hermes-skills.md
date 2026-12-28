# Hermes skills

## Use a skill in a message

In a Hermes thread, type `$` or `/` and pick a skill. Hermes loads it before it starts on your
message. You can name several skills, anywhere in the text, and in a message that steers a running
turn.

T3 Code does not send a Hermes skill's contents to the composer, so typing `:` to paste a skill's
text does not offer them. To read one, open the Skills tab.

The menu lists the skills of the Hermes instance you selected, so instances with different
`HERMES_HOME` folders offer different skills. It includes folders set in `skills.external_dirs` and
`skills.create_dir`, and leaves out skills you turned off with `hermes skills`. Changes to the library appear
within a few minutes, without a restart.

Skills in a project's `.hermes/skills` or `.agents/skills` appear once Hermes trusts that project:
run `hermes skills trust` in its folder. Trust applies to one folder, so a Git worktree needs its
own.

## Browse what Hermes has learned

Hermes saves reusable procedures as skills and improves them as it works. Open the clock button in
web or desktop's sidebar, then **Skills**. On mobile, open **Settings → Hermes → Skills** and choose
the environment that runs Hermes.

Search by name, description, category, or tag, or filter by origin. **Recently changed by Hermes**
shows the latest agent and curator edits recorded by Hermes. Open a skill to read its instructions
and see the names of supporting files. Contents load only when you open a skill; the list updates
while the tab is open.

**Bundled** skills ship with Hermes. **Hermes-created** means Hermes's audit history records an agent
or curator creating the skill. **User** means neither source establishes that origin; an older or
imported skill can appear here even if an agent originally wrote it. A skill Hermes later improves
keeps its original badge. Usage counts come from Hermes's own usage records.

Create, improve, or remove skills by asking Hermes in chat, or use the Hermes CLI. The Skills tab is
read-only and does not change the skill library. Archived skills are not listed.

## When skills are missing

Skills belong to the selected environment, not the device you are viewing them on. The panel uses
the same enabled Hermes instance as Tasks, including its `HERMES_HOME` override. When that instance
has no skills directory, is disabled, or its files cannot be read, the panel explains why instead of
showing an unexplained empty list. Partial or oversized libraries carry a notice; use **Refresh**
after fixing the files. Without Hermes's audit ledger, there is no learning history to display.
