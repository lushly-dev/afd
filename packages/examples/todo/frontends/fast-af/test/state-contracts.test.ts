/** @fileoverview Every violet-elements control entry in state-contracts.json bound with bindControl in Chromium (#4227). */
import { describeStateContracts } from '@afd/example-todo-ui/state-contracts-suite';
import { createServer } from 'vite';

describeStateContracts(createServer);
