// drizzle-kit's durable-sqlite migration sets import their .sql files as text.
declare module '*.sql' {
  const sql: string;
  export default sql;
}
