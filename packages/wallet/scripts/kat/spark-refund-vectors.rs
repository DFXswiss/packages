// Generator of packages/wallet/src/__tests__/fixtures/spark-refund-vectors.json.
//
// The vectors are what the builders of Breez SDK Spark itself produce: this test module is appended to
// crates/spark/src/utils/transactions.rs of https://github.com/breez/spark-sdk at tag 0.28.3 (commit
// a273276885f94cdc52366b9c85993648cd1d7445) and run in crates/spark with
//
//   cargo test --lib device_vectors -- --nocapture         (prints DEVICE_VECTORS_BEGIN[...]DEVICE_VECTORS_END)
//   cargo test --lib print_sequence_vectors -- --nocapture (prints SEQUENCE_VECTORS_BEGIN[...]SEQUENCE_VECTORS_END)
//
// The first list is `vectors` of the fixture, the second its `sequences`. The build needs `protoc`
// (protobuf-compiler). After an update of the SDK, run it again at the new tag: when a transaction changed by one
// byte, the device refuses to sign until its builders follow (src/spark/device/spark-refund-tx.ts).

#[cfg(test)]
mod device_vectors {
    use super::*;
    use crate::bitcoin::sighash_from_tx;
    use crate::core::next_lightning_htlc_sequence;
    use crate::utils::htlc_transactions::{
        CreateLightningHtlcRefundTxsParams, create_lightning_htlc_refund_txs,
    };
    use bitcoin::consensus::encode::serialize_hex;
    use bitcoin::hashes::{Hash, sha256};
    use bitcoin::secp256k1::SecretKey;

    fn key(byte: u8) -> PublicKey {
        let secp = Secp256k1::new();
        PublicKey::from_secret_key(&secp, &SecretKey::from_slice(&[byte; 32]).unwrap())
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn signed(tx: &Transaction, prev: &Transaction) -> String {
        let sighash = sighash_from_tx(tx, 0, first_output(prev).unwrap()).unwrap();
        format!(
            "{{\"tx\":\"{}\",\"sighash\":\"{}\"}}",
            serialize_hex(tx),
            hex(&sighash.to_raw_hash().to_byte_array())
        )
    }

    fn refunds(r: &RefundTransactions, node_tx: &Transaction, direct_tx: Option<&Transaction>) -> String {
        let direct = match (&r.direct_tx, direct_tx) {
            (Some(tx), Some(prev)) => signed(tx, prev),
            _ => "null".to_string(),
        };
        format!(
            "{{\"cpfp\":{},\"direct\":{},\"directFromCpfp\":{}}}",
            signed(&r.cpfp_tx, node_tx),
            direct,
            signed(r.direct_from_cpfp_tx.as_ref().unwrap(), node_tx)
        )
    }

    fn case(name: &str, value: u64, old_sequence: u32, with_direct: bool, htlc: bool, network: Network) -> String {
        let secp = Secp256k1::new();
        let verifying = key(3);
        let receiver = key(7);
        let identity = key(9);
        let leaf_script = Address::p2tr(&secp, verifying.x_only_public_key().0, None, bitcoin::Network::Bitcoin)
            .script_pubkey();
        let parent_tx = create_spark_tx(
            OutPoint { txid: bitcoin::Txid::from_byte_array([1u8; 32]), vout: 0 },
            Sequence::ZERO,
            Amount::from_sat(value),
            leaf_script,
            false,
            true,
        );
        let nodes = create_initial_timelock_node_txs(&parent_tx).unwrap();
        let node_tx = nodes.cpfp_tx;
        let direct_tx = if with_direct { Some(nodes.direct_tx) } else { None };
        let old = Sequence::from_consensus(old_sequence);
        let hash = sha256::Hash::hash(b"device vectors preimage");
        let result = if htlc {
            let (cpfp_sequence, direct_sequence) = next_lightning_htlc_sequence(old).unwrap();
            create_lightning_htlc_refund_txs(CreateLightningHtlcRefundTxsParams {
                node_tx: &node_tx,
                direct_tx: direct_tx.as_ref(),
                cpfp_sequence,
                direct_sequence,
                hash: &hash,
                hash_lock_pubkey: &receiver,
                sequence_lock_pubkey: &identity,
                network,
            })
            .unwrap()
        } else {
            let (cpfp_sequence, direct_sequence) = next_sequence(old).unwrap();
            create_refund_txs(&node_tx, direct_tx.as_ref(), cpfp_sequence, direct_sequence, &receiver, network)
                .unwrap()
        };
        // The renewal of the node tx itself and the refunds that follow it.
        let renewed = create_decremented_timelock_node_txs(&parent_tx, &node_tx).unwrap();
        let renewed_refunds =
            create_initial_timelock_refund_txs(&renewed.cpfp_tx, Some(&renewed.direct_tx), &receiver, network)
                .unwrap();
        let zero = create_zero_timelock_node_txs(&node_tx).unwrap();
        let zero_refunds =
            create_initial_timelock_refund_txs(&zero.cpfp_tx, Some(&zero.direct_tx), &receiver, network).unwrap();
        format!(
            "{{\"name\":\"{}\",\"network\":\"{}\",\"kind\":\"{}\",\"value\":{},\"oldSequence\":{},\"verifyingKey\":\"{}\",\"receiverKey\":\"{}\",\"identityKey\":\"{}\",\"paymentHash\":{},\"parentTx\":\"{}\",\"nodeTx\":\"{}\",\"directTx\":{},\"refunds\":{},\"renewedNode\":{{\"cpfp\":{},\"direct\":{}}},\"renewedRefunds\":{},\"zeroNode\":{{\"cpfp\":{},\"direct\":{}}},\"zeroRefunds\":{}}}",
            name,
            if matches!(network, Network::Mainnet) { "mainnet" } else { "regtest" },
            if htlc { "htlc" } else { "plain" },
            value,
            old_sequence,
            hex(&verifying.serialize()),
            hex(&receiver.serialize()),
            hex(&identity.serialize()),
            if htlc { format!("\"{}\"", hex(&hash.to_byte_array())) } else { "null".to_string() },
            serialize_hex(&parent_tx),
            serialize_hex(&node_tx),
            direct_tx.as_ref().map(|tx| format!("\"{}\"", serialize_hex(tx))).unwrap_or("null".to_string()),
            refunds(&result, &node_tx, direct_tx.as_ref()),
            signed(&renewed.cpfp_tx, &parent_tx),
            signed(&renewed.direct_tx, &parent_tx),
            refunds(&renewed_refunds, &renewed.cpfp_tx, Some(&renewed.direct_tx)),
            signed(&zero.cpfp_tx, &node_tx),
            signed(&zero.direct_tx, &node_tx),
            refunds(&zero_refunds, &zero.cpfp_tx, Some(&zero.direct_tx)),
        )
    }

    #[test]
    fn print_sequence_vectors() {
        use crate::core::{current_sequence, enforce_timelock};
        let flag = 1u32 << 30;
        let mut rows = Vec::new();
        for base in [0u32, 1, 49, 50, 99, 100, 101, 150, 199, 200, 1500, 1987, 1999, 2000, 2050, 2051, 2100, 65435, 65485, 65486, 65500, 65535] {
            for old in [base, flag | base, (1u32 << 22) | base, 0xffff_0000 | base] {
                let seq = Sequence::from_consensus(old);
                let pair = |p: Option<(Sequence, Sequence)>| match p {
                    Some((a, b)) => format!("[{},{}]", a.to_consensus_u32(), b.to_consensus_u32()),
                    None => "null".to_string(),
                };
                rows.push(format!(
                    "{{\"old\":{},\"transfer\":{},\"htlc\":{},\"claim\":{}}}",
                    old,
                    pair(next_sequence(seq)),
                    pair(next_lightning_htlc_sequence(seq)),
                    pair(current_sequence(enforce_timelock(seq)))
                ));
            }
        }
        println!("SEQUENCE_VECTORS_BEGIN[{}]SEQUENCE_VECTORS_END", rows.join(","));
    }

    #[test]
    fn print_device_vectors() {
        let flag = 1u32 << 30;
        let cases = vec![
            case("plain, with direct tx", 100_000, 2000, true, false, Network::Mainnet),
            case("plain, without direct tx", 100_000, 1900, false, false, Network::Mainnet),
            case("plain, regtest, spark sequence flag", 54_321, flag | 1500, true, false, Network::Regtest),
            case("plain, value at the fee", 955, 2000, true, false, Network::Mainnet),
            case("plain, value one above the fee", 956, 2000, true, false, Network::Mainnet),
            case("plain, last step of the timelock", 8, 100, true, false, Network::Mainnet),
            case("htlc, with direct tx", 100_000, 2000, true, true, Network::Mainnet),
            case("htlc, without direct tx", 2_048, 1700, false, true, Network::Mainnet),
            case("htlc, regtest, spark sequence flag", 1_000_000, flag | 300, true, true, Network::Regtest),
            case("htlc, value below the fee", 500, 2000, true, true, Network::Mainnet),
        ];
        println!("DEVICE_VECTORS_BEGIN[{}]DEVICE_VECTORS_END", cases.join(","));
    }
}
