import journal from './meta/_journal.json';
import m0000 from './0000_yielding_gunslinger.sql';
import m0001 from './0001_documents.sql';
import m0002 from './0002_documents_fts.sql';
import m0003 from './0003_knowledge.sql';
import m0004 from './0004_knowledge_fts.sql';
import m0005 from './0005_knowledge_claims_fts.sql';
import m0006 from './0006_knowledge_sections_fts.sql';

  export default {
    journal,
    migrations: {
      m0000,
m0001,
m0002,
m0003,
m0004,
m0005,
m0006
    }
  }
  