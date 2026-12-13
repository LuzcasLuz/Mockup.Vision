# Security policy

## Reporting a problem

Use **Security → Report a vulnerability** on the upstream GitHub repository. Keep sensitive details out of public issues, discussions and pull requests. Include the affected release or commit, browser version, expected behavior and a minimal example made with synthetic data.

Never attach a live key, a personal project, a browser storage dump, a network trace or a client image. If you exposed a key, revoke it with the provider. Removing a local copy does not revoke it.

## Scope

Reports for the current release and `main` are welcome. Areas of interest include project import and export, local recovery, consent, Google requests and unintended files in the source or web downloads.

The editor runs on a dedicated origin. The browser stores the key in localStorage and recovery data in IndexedDB. Only use an instance and browser profile you trust. See [Privacy and terms](public/privacy.html) for storage, removal and sharing details.
