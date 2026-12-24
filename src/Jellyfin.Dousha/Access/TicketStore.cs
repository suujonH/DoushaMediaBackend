using System;
using System.Buffers.Text;
using System.Collections.Generic;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Jellyfin.Dousha.Access;

public sealed record TicketRow(string Ticket, string AccessToken, Guid UserId);

/// <summary>Which access token stands behind a playback ticket.</summary>
public sealed class TicketStore
{
    private readonly DoushaDatabase _database;

    public TicketStore(DoushaDatabase database)
    {
        _database = database;
        using var connection = _database.Open();
        DoushaDatabase.Execute(connection, "CREATE TABLE IF NOT EXISTS Dousha_Ticket (Ticket TEXT PRIMARY KEY, AccessToken TEXT NOT NULL, UserId TEXT NOT NULL, Created INTEGER NOT NULL)");
    }

    public static string TicketFor(string secret, string accessToken)
        => Base64Url.EncodeToString(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes("ticket\n" + accessToken)));

    public string Issue(string secret, string accessToken, Guid userId)
    {
        var ticket = TicketFor(secret, accessToken);
        using var connection = _database.Open();
        DoushaDatabase.Execute(
            connection,
            "INSERT OR REPLACE INTO Dousha_Ticket (Ticket, AccessToken, UserId, Created) VALUES ($ticket, $token, $user, $created)",
            null,
            ("$ticket", ticket),
            ("$token", accessToken),
            ("$user", userId.ToString("N", CultureInfo.InvariantCulture)),
            ("$created", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        return ticket;
    }

    public TicketRow? Find(string ticket)
    {
        using var connection = _database.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT AccessToken, UserId FROM Dousha_Ticket WHERE Ticket = $ticket";
        command.Parameters.AddWithValue("$ticket", ticket);
        using var reader = command.ExecuteReader();
        return reader.Read() ? new TicketRow(ticket, reader.GetString(0), Guid.Parse(reader.GetString(1))) : null;
    }

    public bool Any()
    {
        using var connection = _database.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT EXISTS (SELECT 1 FROM Dousha_Ticket)";
        return Convert.ToInt64(command.ExecuteScalar(), CultureInfo.InvariantCulture) != 0;
    }

    /// <summary>Forgets the tickets of an access token and returns them.</summary>
    public IReadOnlyList<string> RemoveToken(string accessToken)
    {
        using var connection = _database.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "DELETE FROM Dousha_Ticket WHERE AccessToken = $token RETURNING Ticket";
        command.Parameters.AddWithValue("$token", accessToken);
        using var reader = command.ExecuteReader();
        var tickets = new List<string>();
        while (reader.Read())
        {
            tickets.Add(reader.GetString(0));
        }

        return tickets;
    }

    public void RemoveUser(Guid userId)
    {
        using var connection = _database.Open();
        DoushaDatabase.Execute(connection, "DELETE FROM Dousha_Ticket WHERE UserId = $user", null, ("$user", userId.ToString("N", CultureInfo.InvariantCulture)));
    }
}
