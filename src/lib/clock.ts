/** Session time in seconds: runs while recording, stands still while paused. */
export class Clock {
  private banked = 0;
  private since: number | null = null;

  constructor(private now: () => number = () => performance.now() / 1000) {}

  get running() {
    return this.since !== null;
  }

  get time() {
    return this.banked + (this.since === null ? 0 : this.now() - this.since);
  }

  run() {
    this.since ??= this.now();
  }

  pause() {
    this.banked = this.time;
    this.since = null;
  }
}
