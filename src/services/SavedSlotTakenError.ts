/**
 * A run's save refused because the saved-progress slot holds progress the run
 * may not replace: another import saved there since the run started (#218).
 */
export default class SavedSlotTakenError extends Error {
  constructor() {
    super('Another tab saved progress for a different import in this browser, so this run did not save over it.');
    this.name = 'SavedSlotTakenError';
  }
}
