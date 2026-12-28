/**
 * The host commands the shell shows the owner and the host operator, with this installation's container name (core
 * `hostShellCommand`, the one source; the scope is server/host-policy.mjs `ownScope`). Without a readable identity
 * they find the container by its label instead. Only for readers who may know the name: a page or an answer that
 * anyone can get calls core's function without a scope.
 */
// Namespace import: the running shell may cache a core build without newer exports.
import * as core from '@aura/core';
import { ownScope } from '../../server/host-policy.mjs';

export const hostCommand = (command: string): string => core.hostShellCommand(command, ownScope());
export const hostLogs = (): string => core.hostShellLogs(ownScope());
