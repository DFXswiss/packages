#!/usr/bin/env node
// Entry point of the site's commands and services (see lib/cli.mjs); started by run-site.sh. A service keeps the
// process alive with its open server.
import { main } from '../lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2), process.env);
