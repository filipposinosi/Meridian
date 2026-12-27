# Contributing to Meridian

Thanks for helping. Bug reports, fixes and new features are all welcome.

## Before you open a pull request

1. **Sign the CLA.** Meridian is dual-licensed: GPL-3.0-or-later, plus a commercial license (see the [README](README.md#license)). To keep offering both, the maintainer needs the right to license your contribution under each. Read [CLA.md](CLA.md), then add this comment to your pull request:

   > I have read the CLA in CLA.md and I agree to its terms.

   You keep the copyright in your contribution. A pull request without this comment cannot be merged.
2. **If you write code as part of your job,** make sure your employer, university or hospital lets you sign the CLA. If they own the code, they have to sign instead.
3. **Run the checks.** The commands are in [AGENTS.md](AGENTS.md#commands) and [docs/development.md](docs/development.md). In the pull request, say what you ran and what it printed.

## Ground rules

- Every UI string goes in all locale files (`npm run check:locales`).
- Subprocess calls use argument lists, never shell strings.
- Keep pull requests small and focused. If a change affects outputs or default parameters, describe it.
- Meridian is research software and not a medical device (see the README). Do not describe features as clinically validated.
