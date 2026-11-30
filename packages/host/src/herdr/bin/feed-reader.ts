// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { runFeedReaderCli } from '../../../../herdr/src/feed/reader.js';
import { createFeedMovePoller } from '../feed-moves.js';
process.exit(await runFeedReaderCli(process.argv.slice(2), createFeedMovePoller));
