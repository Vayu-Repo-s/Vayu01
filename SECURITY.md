# Security Policy

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

If you discover a security issue in Vayu Performance Tracker, please report it privately using one of the following channels:

- **GitHub Security Advisories**: Open a private vulnerability report on [https://github.com/Vayu-Repo-s/Vayu01/security/advisories](https://github.com/Vayu-Repo-s/Vayu01/security/advisories)
- **Email**: Send details to `hello@vayuagents.com`

### What to Include

- A clear description of the vulnerability and its potential impact
- Step-by-step instructions or a minimal proof-of-concept to reproduce the issue
- Affected endpoints, database tables/policies, or components
- Any suggested remediation, if known

### Response Timeline

- **Acknowledgment**: Within 48 hours of receipt
- **Triage & Assessment**: Within 5 business days
- **Fix & Disclosure**: We will coordinate with you on remediation and responsible disclosure once a fix is verified.

## Supported Versions

Security updates are applied to the `main` branch. Self-hosted deployments should track the latest `main` release.

## Security Posture Overview

Vayu Performance Tracker is designed with defense-in-depth for multi-tenant agency and marketing workflows:

- **Postgres RLS Tenant Isolation**: Workspace data is isolated at the database layer using PostgreSQL Row-Level Security policies tied to authenticated workspace memberships.
- **Column-Level Editor Privacy**: Role-based access control ensures `Editor` accounts cannot query or receive sensitive financial fields (spend, revenue, ROAS, CPA) or private admin notes.
- **CSP, HSTS & Same-Origin CSRF Guards**: HTTP security headers (Content-Security-Policy, Strict-Transport-Security) and same-origin checks protect mutating API routes against cross-site request forgery.
- **Opt-In Redacted Telemetry**: Error tracking and product analytics (PostHog) are disabled unless explicitly configured and strip sensitive fields, user identifiers, messages, and financial data.
