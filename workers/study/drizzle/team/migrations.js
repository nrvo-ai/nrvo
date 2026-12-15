import journal from './meta/_journal.json';
import m0000 from './0000_team.sql';
import m0001 from './0001_knowledge_fts.sql';
import m0002 from './0002_knowledge_sections_fts.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002
    }
  }
  