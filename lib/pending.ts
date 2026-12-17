/* The subjects that arrived in a delta and should be checked before the next
   normal run looks for resources without a report. A subject stays in the set
   until a run has tried it, so subjects arriving during a run are picked up by
   the run after it. */
export class PendingSubjects {
  private readonly subjects = new Set<string>();

  /* Adds the subjects of a delta. Subjects already waiting are kept once. */
  add(subjects: Iterable<string>): void {
    for (const subject of subjects) {
      this.subjects.add(subject);
    }
  }

  /* Takes all subjects out of the set: the run that takes them is the run
     that tries them, so a subject is never checked twice for one arrival. */
  take(): string[] {
    const subjects = [...this.subjects];
    this.subjects.clear();
    return subjects;
  }

  get size(): number {
    return this.subjects.size;
  }
}
