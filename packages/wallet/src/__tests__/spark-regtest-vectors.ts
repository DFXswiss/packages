import base from './fixtures/derivation-v1.json';
import regtest from './fixtures/spark-regtest-addresses.json';

/**
 * The derivation v1 vectors (fixtures/derivation-v1.json, frozen) with the Spark regtest address of each identity key
 * from fixtures/spark-regtest-addresses.json, which an external generator recorded. A vector without its regtest
 * address, or with another identity key there, fails at once.
 */
function withRegtest(vector: (typeof base.vectors)[number]) {
  const entry = regtest.vectors.find((candidate) => candidate.name === vector.name);
  if (!entry || entry.identityPublicKey !== vector.spark.identityPublicKey) {
    throw new Error(`no Spark regtest address for the vector ${vector.name}`);
  }
  return { ...vector, spark: { ...vector.spark, regtest: { address: entry.address } } };
}

export const fixture = { ...base, vectors: base.vectors.map(withRegtest) };
