# Setting up and running a release

Written for whoever at Eden AI publishes this extension. It is deliberately not written
for the person who built it: if only one person can follow it, it has failed.

Nothing here is in the repository's control. The repository holds the workflows; this
holds the four things outside it that have to exist first, in the order they have to
exist in.

## 1. The Marketplace publisher

**This one is done.** The publisher `edenai`, display name `Eden AI`, exists at
<https://marketplace.visualstudio.com/manage>. It is administered through a shared Eden
AI account rather than any one person's; ask internally who holds it, the answer does not
belong in a public file. A routine release does not need it: see section 3 for why.

It is recorded here because two things about it are permanent and worth knowing before
anyone proposes changing them:

- The **ID** `edenai` cannot be changed. It is the first half of the public extension
  identifier `edenai.eden-ai`. A different one means a new listing, with none of the
  installs, ratings or reviews of the old one. `package.json` says
  `"publisher": "edenai"` and a test holds it there, so the two cannot drift apart
  unnoticed.
- Changing the **display name** revokes the verified badge.

### Adding named people to the publisher

The publisher has its own membership. This is the part people get wrong: adding someone
to the Azure DevOps organisation behind it does **not** give them the publisher. They are
separate systems with separate roles.

On the publisher's page, open **Members** and add a second Eden AI identity as **Owner**.
The roles are:

- **Owner**: publish and manage extensions, change publisher settings, manage members.
- **Contributor**: publish and manage extensions. Cannot change settings or membership.
- **Creator**: publish, but cannot see or manage anyone else's extensions.
- **Reader**: look, and nothing else.

A Contributor can ship a release but cannot add anybody, so a publisher whose only
administrator is unavailable is a publisher nobody can change. Adding named Owners is how
that is fixed, and it is worth doing even where a shared account already provides
continuity: a named member can be granted and revoked per person, and their actions are
attributable, where a shared account's are not.

The field asks for a **User ID**, which is not something you pick. The person being added
signs in at <https://marketplace.visualstudio.com/>, hovers over their own name at the top
right of the page, and copies the User ID shown there. They have to have signed in at
least once for it to exist. Use that ID rather than their email address: adding by email
commonly fails with `TF14045 - The identity could not be found`.

If you do add one, test it rather than assuming it: have that person sign in from their
own session and add a third. That is the difference between shared administration and a
list of names, and it is cheap to find out now.

Note: Azure DevOps itself has exactly one designated organisation owner, not several. A
publisher Owner is not an Azure DevOps owner, and neither substitutes for the other.

## 2. The GitHub repository and its controls

The repository goes in the Eden AI organisation, owned by the organisation from its first
commit rather than moved there later.

In **Settings > Rules > Rulesets**, create two:

- One on the default branch: require a pull request, require review, require the status
  check to pass, and block force pushes and deletion. The check to require is the **job**,
  which is named `check`, not the workflow, which is named `ci`. Confirm the exact context
  on a run that has already completed before you require it, or you will require a name
  nothing reports and block every merge. Put a staffed team in `CODEOWNERS`
  for `.github/workflows/` and `scripts/`, and require code-owner review on them. Those
  files decide what gets published, so a change to them should not be reviewable by
  whoever wrote it.
- One on tags matching `v*`: restrict who can create them, and block updating and
  deleting them. Branch protection does not protect tags, and the release trusts tags.

Dependabot is configured for npm and for the actions themselves, weekly. The actions are
pinned to commits rather than to tags, and a test refuses a bare tag, so a Dependabot pull
request that moves a pin is a change somebody reviews rather than one that happens.

The release workflow checks that `main` can reach the tagged commit. That check is worth
having and is not a substitute for the ruleset: on an unprotected branch, a commit pushed
straight to `main` is reachable too. The ruleset is what makes reachability mean reviewed.

The environment named `marketplace` is **already created**, in **Settings >
Environments**, with deployment restricted to the `v*` tag pattern and no secret, because
it needs none. See the next section for why.

Its reviewer list currently holds one person, and **prevent self-review is off**, which
means whoever pushes the tag can approve their own release. That is a deliberate choice
and it is worth being clear about what it buys and what it does not. It stops a tag
pushed by accident from publishing on its own, because somebody has to come back and
click. It does not give the release a second pair of eyes, because the person clicking is
the person who tagged.

The stronger setting is a team of reviewers with prevent self-review on, so that the
approval has to come from somebody else. Changing it is two clicks on that page, and it
is the first thing to revisit once more than one person releases this.

The name matters: the workflow says `environment: marketplace`, and the Trusted
Publishing policy will name it too. Create it before the first tag rather than letting
the first run create it: GitHub will happily create an environment a workflow refers to,
and what it will not create is a single one of its protection rules. An environment that
exists with no reviewers is not a gate, and it looks exactly like one in the run log.

## 3. Trusted Publishing, which is why there is no token

Personal access tokens were the old way. **Global personal access tokens in Azure DevOps
are retired on 1 December 2026**, so they are not an option worth building on.

Instead, on the publisher's page at <https://marketplace.visualstudio.com/manage>, open
**Trusted Publishing** and create a policy:

| Field | Value |
| --- | --- |
| Policy name | `Release workflow` |
| Repository owner | `edenai` |
| Repository | `edenai-vscode` |
| Workflow | `release.yml` |
| Environment | `marketplace` |

That is the whole credential. When the release runs, GitHub signs a short-lived token
saying which repository, which workflow file and which environment asked for it, and the
Marketplace trades it for a credential valid for fifteen minutes. Nothing is stored in
GitHub, nothing expires with a person, and there is nothing to rotate or to leak.

Two consequences worth knowing:

- Those three names are now part of the credential. Renaming the repository, renaming
  `release.yml` or renaming the environment breaks the release. It fails closed, which is
  the right direction, but it will look mysterious unless you remember this page.
- On a private repository, the policy must be used within 48 hours of being created or it
  lapses. It can be reopened for another 48 hours.

The workflow already does its part: the publish job carries `id-token: write` and runs
`vsce publish --oidc`, and a test fails if either disappears or if the build job is ever
given the same permission.

## 4. The verified badge

The badge comes from a DNS record on a domain Eden AI controls. A publisher Owner starts
verification from the publisher page, IT publishes the exact TXT record the portal gives,
and the Owner completes it.

Keep this with IT rather than with whoever ships releases: the release engineer does not
need registrar access, and the domain outliving any one employee is the point. Expect to
lose the badge if the domain lapses, if DNS control moves without the record following,
or if the publisher's display name is changed.

Do not block the first release on it. Eligibility has its own requirements and the badge
is a later tidy-up, not a prerequisite. The irreversible decision is the publisher ID.

## Running a release

Once the four are in place:

1. Decide the version. Set it in `package.json` and open `CHANGELOG.md` with a `## x.y.z`
   heading for it, as the first heading in the file.
2. Merge that through a reviewed pull request, so the commit is on `main`.
3. Tag it `vx.y.z` and push the tag. The tag and the manifest must agree exactly; the
   workflow refuses otherwise.
4. The `build` job runs with no credentials. It checks the tag, the changelog and the
   ancestry, runs the type check and the tests, builds the package, opens it and reads
   what is inside, and publishes the file with its SHA-256.
5. A reviewer approves the `marketplace` environment. What they are approving is a file
   that already exists: download the artifact and look at it, and compare its SHA-256 to
   the one printed in the build summary. With self-review allowed, this may be the same
   person who tagged, so the comparison is the only check left at this point. Make it.
6. The `publish` job re-checks that digest and publishes that exact file.

### When it goes wrong

Three different situations, and the tag rules mean they are not interchangeable. Tags
matching `v*` cannot be updated or deleted, so "delete it and tag again" is not available
once a tag exists.

- **GitHub refused to create the tag.** Nothing exists yet. This is an authorisation
  problem: check you are allowed to create `v*` tags, check the commit you are tagging,
  and try again.
- **The tag exists and the build job failed its own checks.** The version, the changelog
  and the ancestry are read out of the tagged commit, so the tagged tree is wrong and
  cannot be corrected in place. Merge the correction through a pull request and release a
  new version under a new tag. The failed version number is not spent on the Marketplace,
  but the tag name is gone.
- **The tag exists and something transient failed**, such as a runner, an approval or the
  policy. Fix the external condition and re-run the same run. Check the Marketplace first
  if the failure happened at or after the publish step.
- **The digest does not match.** Stop, and do not re-run. The file that would be published
  is not the file that was built, and that is worth understanding before anything else.
- **The job fails at or after `vsce publish`.** Check the Marketplace before retrying. A
  red run does not prove nothing was published, and a version number cannot be reused.
  If the version is live, ship the fix as a higher version. There is no way to replace
  the bytes of a published version and no way to recall it from anyone who installed it.
- **"That version already exists."** It does not follow that this run put it there. Check
  what is live against the retained artifact before deciding anything.

### What to record for each release

The run URL, the commit, the tag, the SHA-256 of the package and the version that ended
up on the Marketplace. The digest is what lets anyone later establish which bytes are
live, so it is the one that matters most.

Put it somewhere that outlives the run. Actions artifacts and logs expire, so the build
summary where the digest is printed will not be there in a year. Keep a copy of the
`.vsix` alongside the record if the company has anywhere durable to put it.

### Bumping the version

Three files have to agree, and the release refuses if the first two do not:

- `package.json`, the `version` field.
- `CHANGELOG.md`, a `## x.y.z` heading, first in the file.
- `package-lock.json`, where the version appears twice near the top. `npm version` or a
  plain `npm install` after editing `package.json` updates it.

## The acceptance test for all of this

Not a checklist, an actual rehearsal: a release that publishes without anybody touching
the first person's machine and without anybody signing in to the Marketplace
interactively. That is what Trusted Publishing buys, and it is the whole point.

The fuller version of the same test, worth running once there is a second releaser:
somebody other than the person who built the extension creates the tag, and a third
person approves it. That is the one that proves this is not one person's pipeline.
