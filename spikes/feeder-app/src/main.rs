use feeder_spike::{abuse, audio, isolation, proclaim};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "--feed") { return isolation::child(&args[1]).await; }
    match args.first().map(String::as_str) {
        Some("abuse") => abuse::run(args.get(1).cloned()).await,
        Some("isolation") => isolation::test().await,
        Some("devices") => audio::list(),
        Some("capture") => audio::watch(&args[1], args[2].parse::<usize>()? - 1).await,
        Some("e2e") => abuse::end_to_end(&args[1]).await,
        Some("proclaim-bench") => proclaim::bench(),
        Some("proclaim") => {
            let (client, db) = (proclaim::Client::new("http://127.0.0.1:52195"), proclaim::find_db()?);
            println!("{}", serde_json::to_string(&client.snapshot(&db).await)?);
            Ok(())
        }
        _ => anyhow::bail!("usage: feeder-spike abuse [scenario] | isolation | devices | e2e LOOPBACK_ID | capture ID CHANNEL | proclaim | proclaim-bench"),
    }
}
