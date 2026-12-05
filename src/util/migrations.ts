/** A shipped migration file identified by the schema version it brings a database to. */
export interface Migration {
  readonly version: number;
  readonly file: string;
}
