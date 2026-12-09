/**
 * Copyright (c) 2019, Microsoft Corporation (MIT License).
 */

import { IDisposable } from './types';

interface IListener<T> {
  (e: T): void;
}

export interface IEvent<T> {
  (listener: (e: T) => any): IDisposable;
}

export class EventEmitter2<T> {
  private _listeners: Array<{ listener: IListener<T> }> = [];
  private _event?: IEvent<T>;

  public get event(): IEvent<T> {
    if (!this._event) {
      this._event = (listener: (e: T) => any) => {
        const entry = { listener };
        this._listeners.push(entry);
        const disposable = {
          dispose: () => {
            const index = this._listeners.indexOf(entry);
            if (index !== -1) {
              this._listeners.splice(index, 1);
            }
          }
        };
        return disposable;
      };
    }
    return this._event;
  }

  public fire(data: T): void {
    const queue: Array<IListener<T>> = [];
    for (let i = 0; i < this._listeners.length; i++) {
      queue.push(this._listeners[i].listener);
    }
    for (let i = 0; i < queue.length; i++) {
      queue[i].call(undefined, data);
    }
  }
}
