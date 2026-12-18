// Generator of packages/wallet/src/__tests__/fixtures/spark-renewal-vectors.json: the transactions of a leaf renewal.
//
// The vectors are what Breez SDK Spark itself builds: this test module is appended to
// crates/spark/src/services/timelock_manager.rs of https://github.com/breez/spark-sdk at tag 0.28.3 (commit
// a273276885f94cdc52366b9c85993648cd1d7445) and run in crates/spark with
//
//   cargo test --lib print_renewal_vectors -- --nocapture   (prints RENEWAL_VECTORS_BEGIN[...]RENEWAL_VECTORS_END)
//
// It sits in that file, and not next to spark-refund-vectors.rs in utils/transactions.rs, because two things it
// records are private to the timelock manager: `RenewalArm::for_leaf`, the SDK's own choice of the kind of a renewal,
// and `decrement_refund_signing_jobs`, which builds the whole decrement.
//
// What is the SDK's and what is this module's:
// - the arm of every leaf is the answer of `RenewalArm::for_leaf`;
// - the decrement is the answer of `decrement_refund_signing_jobs`, job for job;
// - the three arms that build node transactions (`renew_refund`, `renew_node`, `renew_zero_timelock`) end in a call
//   of the operators, so they cannot run here. `jobs_of` makes the calls of the SDK's builders those functions make,
//   in their order and with their arguments (`create_decremented_timelock_node_txs`, `create_zero_timelock_node_txs`,
//   `create_initial_timelock_node_txs`, `create_initial_timelock_refund_txs`, `first_output`), with the fee ladder
//   off, as the SDK keeps it for a remote signer (`finalize_spark_wallet_config`, crates/breez-sdk/core/src/
//   sdk_builder.rs). Every hash is `sighash_from_tx(tx, 0, parent_tx_out)`, as `sign_signing_jobs` computes it.
//
// The build needs `protoc` (protobuf-compiler). After an update of the SDK, run it again at the new tag: when a
// transaction changed by one byte, the device refuses to sign a renewal until its builders follow
// (src/spark/device/spark-renewal.ts).

#[cfg(test)]
mod device_renewal_vectors {
    use super::*;
    use crate::bitcoin::sighash_from_tx;
    use crate::tree::TreeNodeStatus;
    use crate::tree::tests::create_test_leaf_held_under;
    use crate::utils::transactions::create_spark_tx;
    use bitcoin::consensus::encode::serialize_hex;
    use bitcoin::hashes::Hash;
    use bitcoin::secp256k1::{Secp256k1, SecretKey};
    use bitcoin::{Address, Amount, OutPoint, Sequence, Transaction, TxOut};

    const FLAG: u32 = 1 << 30;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// The sequence of the direct variant: 50 blocks above, with the same flag.
    fn direct_of(sequence: u32) -> Sequence {
        Sequence::from_consensus(((sequence & 0xffff) + 50) | (sequence & FLAG))
    }

    fn job(job_type: SigningJobType, tx: &Transaction, parent_tx_out: &TxOut) -> (SigningJobType, Transaction, TxOut) {
        (job_type, tx.clone(), parent_tx_out.clone())
    }

    /// The signing jobs of the arm, as the `renew_*` function of the arm builds them.
    fn jobs_of(
        arm: RenewalArm,
        leaf: &TreeNode,
        parent_node_tx: &Transaction,
        signing_public_key: PublicKey,
        network: Network,
    ) -> Vec<(SigningJobType, Transaction, TxOut)> {
        let mut jobs = Vec::new();
        let node_tx = &leaf.node_tx;
        match arm {
            // `decrement_refund`.
            RenewalArm::DecrementRefund => {
                for j in decrement_refund_signing_jobs(leaf, signing_public_key, network).unwrap() {
                    jobs.push((j.job_type, j.tx, j.parent_tx_out));
                }
            }
            // `renew_zero_timelock`.
            RenewalArm::ZeroTimelock => {
                let NodeTransactions { cpfp_tx: cpfp_node_tx, direct_tx: direct_node_tx } =
                    create_zero_timelock_node_txs(node_tx).unwrap();
                jobs.push(job(SigningJobType::CpfpNode, &cpfp_node_tx, first_output(node_tx).unwrap()));
                jobs.push(job(SigningJobType::DirectNode, &direct_node_tx, first_output(node_tx).unwrap()));
                let RefundTransactions { cpfp_tx: cpfp_refund_tx, direct_from_cpfp_tx, .. } =
                    create_initial_timelock_refund_txs(&cpfp_node_tx, Some(&direct_node_tx), &signing_public_key, network)
                        .unwrap();
                jobs.push(job(SigningJobType::CpfpRefund, &cpfp_refund_tx, first_output(&cpfp_node_tx).unwrap()));
                if let Some(tx) = direct_from_cpfp_tx {
                    jobs.push(job(SigningJobType::DirectFromCpfpRefund, &tx, first_output(&cpfp_node_tx).unwrap()));
                }
            }
            // `renew_node`.
            RenewalArm::Node => {
                let NodeTransactions { cpfp_tx: cpfp_split_node_tx, direct_tx: direct_split_node_tx } =
                    create_zero_timelock_node_txs(parent_node_tx).unwrap();
                jobs.push(job(SigningJobType::CpfpSplitNode, &cpfp_split_node_tx, first_output(parent_node_tx).unwrap()));
                jobs.push(job(
                    SigningJobType::DirectSplitNode,
                    &direct_split_node_tx,
                    first_output(parent_node_tx).unwrap(),
                ));
                let NodeTransactions { cpfp_tx: cpfp_node_tx, direct_tx: direct_node_tx } =
                    create_initial_timelock_node_txs(&cpfp_split_node_tx).unwrap();
                jobs.push(job(SigningJobType::CpfpNode, &cpfp_node_tx, first_output(&cpfp_split_node_tx).unwrap()));
                jobs.push(job(SigningJobType::DirectNode, &direct_node_tx, first_output(&cpfp_split_node_tx).unwrap()));
                let RefundTransactions { cpfp_tx, direct_tx, direct_from_cpfp_tx } =
                    create_initial_timelock_refund_txs(&cpfp_node_tx, Some(&direct_node_tx), &signing_public_key, network)
                        .unwrap();
                jobs.push(job(SigningJobType::CpfpRefund, &cpfp_tx, first_output(&cpfp_node_tx).unwrap()));
                if let Some(tx) = direct_tx {
                    jobs.push(job(SigningJobType::DirectRefund, &tx, first_output(&direct_node_tx).unwrap()));
                }
                if let Some(tx) = direct_from_cpfp_tx {
                    jobs.push(job(SigningJobType::DirectFromCpfpRefund, &tx, first_output(&cpfp_node_tx).unwrap()));
                }
            }
            // `renew_refund`, with the fee ladder off.
            RenewalArm::Refund => {
                let NodeTransactions { cpfp_tx: cpfp_node_tx, direct_tx: direct_node_tx } =
                    create_decremented_timelock_node_txs(parent_node_tx, node_tx).unwrap();
                jobs.push(job(SigningJobType::CpfpNode, &cpfp_node_tx, first_output(parent_node_tx).unwrap()));
                jobs.push(job(SigningJobType::DirectNode, &direct_node_tx, first_output(parent_node_tx).unwrap()));
                let RefundTransactions { cpfp_tx, direct_tx, direct_from_cpfp_tx } =
                    create_initial_timelock_refund_txs(&cpfp_node_tx, Some(&direct_node_tx), &signing_public_key, network)
                        .unwrap();
                jobs.push(job(SigningJobType::CpfpRefund, &cpfp_tx, first_output(&cpfp_node_tx).unwrap()));
                if let Some(tx) = direct_tx {
                    jobs.push(job(SigningJobType::DirectRefund, &tx, first_output(&direct_node_tx).unwrap()));
                }
                if let Some(tx) = direct_from_cpfp_tx {
                    jobs.push(job(SigningJobType::DirectFromCpfpRefund, &tx, first_output(&cpfp_node_tx).unwrap()));
                }
            }
        }
        jobs
    }

    #[allow(clippy::too_many_arguments)]
    fn case(
        name: &str,
        network: Network,
        value: u64,
        node_sequence: u32,
        refund_sequence: u32,
        returned: bool,
        with_direct: bool,
        with_direct_refunds: bool,
    ) -> String {
        let secp = Secp256k1::new();
        // The key the leaf is held under: the wallet's own key of the leaf.
        let own = PublicKey::from_secret_key(&secp, &SecretKey::from_slice(&[5u8; 32]).unwrap());
        // The verifying key of the test leaf is that key plus the key share of the operators.
        let mut leaf = create_test_leaf_held_under("leaf", own);
        let verifying = leaf.verifying_public_key;
        let operator = leaf.signing_keyshare.public_key;
        assert_eq!(own.combine(&operator).unwrap(), verifying);
        let leaf_script =
            Address::p2tr(&secp, verifying.x_only_public_key().0, None, bitcoin::Network::Bitcoin).script_pubkey();
        let parent_node_tx = create_spark_tx(
            OutPoint { txid: bitcoin::Txid::from_byte_array([1u8; 32]), vout: 0 },
            Sequence::ZERO,
            Amount::from_sat(value),
            leaf_script.clone(),
            false,
            true,
        );
        let parent_outpoint = OutPoint { txid: parent_node_tx.compute_txid(), vout: 0 };
        leaf.value = value;
        leaf.node_tx = create_spark_tx(
            parent_outpoint,
            Sequence::from_consensus(node_sequence),
            Amount::from_sat(value),
            leaf_script.clone(),
            false,
            true,
        );
        leaf.direct_tx = if with_direct {
            Some(create_spark_tx(
                parent_outpoint,
                direct_of(node_sequence),
                Amount::from_sat(value),
                leaf_script.clone(),
                true,
                false,
            ))
        } else {
            None
        };
        // The refunds the leaf has before the renewal: they pay the key it is held under.
        let current = create_refund_txs(
            &leaf.node_tx,
            leaf.direct_tx.as_ref(),
            Sequence::from_consensus(refund_sequence),
            direct_of(refund_sequence),
            &own,
            network,
        )
        .unwrap();
        leaf.refund_tx = Some(current.cpfp_tx);
        leaf.direct_refund_tx = if with_direct_refunds { current.direct_tx } else { None };
        leaf.direct_from_cpfp_refund_tx = if with_direct_refunds { current.direct_from_cpfp_tx } else { None };
        if returned {
            leaf.status = TreeNodeStatus::Returned;
        }

        let arm = RenewalArm::for_leaf(&leaf);
        let kind = match arm {
            RenewalArm::DecrementRefund => "decrement",
            RenewalArm::ZeroTimelock => "zero",
            RenewalArm::Node => "node",
            RenewalArm::Refund => "refund",
        };
        let jobs = jobs_of(arm, &leaf, &parent_node_tx, own, network)
            .iter()
            .map(|(job_type, tx, parent_tx_out)| {
                let sighash = sighash_from_tx(tx, 0, parent_tx_out).unwrap();
                format!(
                    "{{\"type\":\"{:?}\",\"tx\":\"{}\",\"sighash\":\"{}\"}}",
                    job_type,
                    serialize_hex(tx),
                    hex(&sighash.to_raw_hash().to_byte_array())
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"name\":\"{}\",\"network\":\"{}\",\"kind\":\"{}\",\"arm\":\"{:?}\",\"buildsOnParent\":{},\"returned\":{},\"needsRenewal\":{},\"value\":{},\"ownKey\":\"{}\",\"operatorKey\":\"{}\",\"verifyingKey\":\"{}\",\"parentNodeTx\":\"{}\",\"nodeTx\":\"{}\",\"directTx\":{},\"refundSequence\":{},\"jobs\":[{}]}}",
            name,
            if matches!(network, Network::Mainnet) { "mainnet" } else { "regtest" },
            kind,
            arm,
            arm.builds_on_parent(),
            returned,
            leaf.needs_renewal().unwrap(),
            value,
            hex(&own.serialize()),
            hex(&operator.serialize()),
            hex(&verifying.serialize()),
            serialize_hex(&parent_node_tx),
            serialize_hex(&leaf.node_tx),
            leaf.direct_tx.as_ref().map(|tx| format!("\"{}\"", serialize_hex(tx))).unwrap_or("null".to_string()),
            refund_sequence,
            jobs,
        )
    }

    #[test]
    fn print_renewal_vectors() {
        let m = Network::Mainnet;
        let r = Network::Regtest;
        let cases = vec![
            // The default arm: the refund timelock is low, the node transaction has steps left.
            case("refund, node at the initial timelock", m, 100_000, 2000, 100, false, true, true),
            case("refund, regtest, spark sequence flag", r, 54_321, FLAG | 1500, FLAG | 100, false, true, true),
            case("refund, refund timelock at zero", m, 2_048, 1200, 0, false, true, true),
            case("refund, last step above the node arm", m, 4_096, 200, 100, false, true, true),
            case("refund, node one block above the node arm", m, 1_024, FLAG | 101, FLAG | 100, false, true, true),
            case("refund, value at the fee", m, 955, 2000, 100, false, true, true),
            case("refund, value one above the fee", m, 956, 2000, 100, false, true, true),
            case("refund, value twice the fee", m, 1_910, 2000, 100, false, true, true),
            case("refund, value one above twice the fee", m, 1_911, 2000, 100, false, true, true),
            case("refund, leaf without a direct transaction", m, 8_192, 1900, 100, false, false, false),
            case("refund, returned leaf at the decrement threshold", m, 10_000, FLAG | 1000, FLAG | 300, true, true, true),
            case("refund, returned leaf below the threshold", r, 10_000, 1000, 200, true, true, true),
            // The node transaction's timelock is at most 100, and not 0.
            case("node, node at the last step", m, 100_000, 100, 100, false, true, true),
            case("node, regtest, spark sequence flag", r, 54_321, FLAG | 50, FLAG | 0, false, true, true),
            case("node, node at one block", m, 16_384, 1, 100, false, true, true),
            case("node, value at the fee", m, 955, 100, 0, false, true, true),
            case("node, value one above the fee", m, 956, 100, 0, false, true, true),
            case("node, value one above twice the fee", m, 1_911, 100, 0, false, true, true),
            case("node, returned leaf at the threshold", m, 10_000, FLAG | 100, FLAG | 300, true, true, true),
            // The node transaction's timelock is 0.
            case("zero, node at zero", m, 100_000, 0, 100, false, true, true),
            case("zero, regtest, spark sequence flag", r, 54_321, FLAG, FLAG | 100, false, true, true),
            case("zero, value at the fee", m, 955, 0, 0, false, true, true),
            case("zero, value one above the fee", m, 956, 0, 0, false, true, true),
            case("zero, returned leaf below the threshold", m, 10_000, FLAG, FLAG | 200, true, true, true),
            case("zero, leaf without a direct transaction", m, 512, 0, 100, false, false, false),
            // A returned leaf whose refund timelock is above 300: only the refunds, one step lower.
            case("decrement, returned leaf", m, 10_000, FLAG | 1000, FLAG | 500, true, true, true),
            case("decrement, regtest, no spark sequence flag", r, 54_321, 1000, 500, true, true, true),
            case("decrement, unaligned refund timelock", m, 10_000, FLAG | 1000, FLAG | 550, true, true, true),
            case("decrement, one block above the threshold", m, 10_000, FLAG | 1000, FLAG | 301, true, true, true),
            case("decrement, refund at the initial timelock", m, 100_000, FLAG | 2000, FLAG | 2000, true, true, true),
            case("decrement, leaf without direct refunds", m, 10_000, FLAG | 1000, FLAG | 500, true, true, false),
            case("decrement, leaf without a direct transaction", m, 10_000, FLAG | 1000, FLAG | 500, true, false, false),
            case("decrement, value at the fee", m, 955, FLAG | 1000, FLAG | 500, true, true, true),
            case("decrement, value one above the fee", m, 956, FLAG | 1000, FLAG | 500, true, true, true),
            case("decrement, node at zero", m, 10_000, FLAG, FLAG | 500, true, true, true),
        ];
        println!("RENEWAL_VECTORS_BEGIN[{}]RENEWAL_VECTORS_END", cases.join(","));
    }
}
