/**
 * Copyright (c) 2019, Microsoft Corporation (MIT License).
 */

import * as assert from 'assert';
import { EventEmitter2 } from './eventEmitter2';

describe('EventEmitter2', () => {
  it('should fire listeners multiple times', () => {
    const order: string[] = [];
    const emitter = new EventEmitter2<number>();
    emitter.event(data => order.push(data + 'a'));
    emitter.event(data => order.push(data + 'b'));
    emitter.fire(1);
    emitter.fire(2);
    assert.deepEqual(order, [ '1a', '1b', '2a', '2b' ]);
  });

  it('should not fire listeners once disposed', () => {
    const order: string[] = [];
    const emitter = new EventEmitter2<number>();
    emitter.event(data => order.push(data + 'a'));
    const disposeB = emitter.event(data => order.push(data + 'b'));
    emitter.event(data => order.push(data + 'c'));
    emitter.fire(1);
    disposeB.dispose();
    emitter.fire(2);
    assert.deepEqual(order, [ '1a', '1b', '1c', '2a', '2c' ]);
  });

  it('should dispose only the specified registration of a shared listener', () => {
    const order: string[] = [];
    const emitter = new EventEmitter2<void>();
    const shared = (): void => { order.push('shared'); };
    emitter.event(shared);
    emitter.event(() => order.push('other'));
    const last = emitter.event(shared);
    last.dispose();
    emitter.fire();
    assert.deepEqual(order, ['shared', 'other']);
  });

  it('should preserve a new registration when an old one is disposed again', () => {
    const emitter = new EventEmitter2<number>();
    const received: number[] = [];
    const listener = (value: number): void => { received.push(value); };
    const old = emitter.event(listener);
    old.dispose();
    emitter.event(listener);
    old.dispose();
    emitter.fire(42);
    assert.deepEqual(received, [42]);
  });
});
