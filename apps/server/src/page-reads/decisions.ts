/** Erasure keeps the users row. Removing its projection also cascades to keyword rows. */
export const ERASE_USER_WORDS_SQL = "delete from user_words where user_id = ?1";
