# greenware.sh

The short install address. `curl -fsSL greenware.sh | sh` gets the latest release's `install.sh`; a browser goes to the GitHub repo. Hosted on Vercel (project `greenware-sh`); deploy with `vercel deploy --prod` from this folder.

Git deploys: only pushes to `main` that change `site/` (or the root `.vercelignore`) redeploy production. `vercel.json` turns off deployments for every other branch and pull request (`git.deploymentEnabled`), and its `ignoreCommand` skips `main` pushes that don't touch this folder.
