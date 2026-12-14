# Security policy

## Supported versions

Only the latest release receives security fixes.

## Reporting a vulnerability

Please **do not open a public issue**. Report privately through
[GitHub private vulnerability reporting](https://github.com/Smejia11/ai-code-runner-sm/security/advisories/new).

Read [THREAT-MODEL.md](./THREAT-MODEL.md) first: it defines what is and is not a
vulnerability in this project. Reports about the `local-unsafe` provider, or about
upstream components (Linux kernel, nono, Node.js, E2B), are out of scope here.

### What a report must include

Put the essence in one short paragraph (six sentences or fewer), then:

1. **Affected version**: an exact version or commit SHA, not "latest". Check that the
   problem still exists on the current `main`.
2. **Deployment and threat assumptions**: provider, operating system, kernel version and
   options used.
3. **A reproducible input**: the exact `code` or `testFiles` and the `run()` options that
   demonstrate the issue, plus the observed and expected result.
4. **Verifiable facts only**: no speculative implications.
5. A proposed fix is welcome but not required.

### AI-assisted reports

AI-assisted reports are welcome **only if a human has validated them** before sending:
the reproducible input must actually reproduce the issue on the current code. Reports
without a working reproduction will be closed. If an AI helped, say so.

## What happens next

- Acknowledgement within 7 days.
- Fixes are developed privately and released together with a security advisory for all
  supported versions, so the patch does not reveal the issue before users can update.
- Credit is given in the advisory unless you prefer otherwise.
